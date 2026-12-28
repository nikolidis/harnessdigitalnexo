import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, registerTestAgent, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { STRUCTURED_OUTPUT_INSTRUCTION, STRUCTURED_OUTPUT_TOOL, StructuredChildren } from '../src/structured.ts'

const schema = { type: 'object' as const, properties: { v: { type: 'string' as const } }, required: ['v'] }

async function setup(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  return ctx
}

/** Announce an Agent with its own scope under `id`, as the Agent loop does for a new child. */
async function announce(ctx: Context, id: SessionId): Promise<{ agent: Agent; dispose: () => Promise<void> }> {
  const session = await createUnpublishedSession(ctx, { id })
  const agent = await scopedAgent(ctx, session)
  const dispose = registerTestAgent(ctx, agent)
  await dispose
  return { agent, dispose: async () => { await dispose() } }
}

function toolNames(ctx: Context, agent: Agent): string[] {
  return ctx.tools.getAll(agent).map(tool => tool.name)
}

describe('StructuredChildren', () => {
  it('adds the capture tool and instruction only to the Agent announced under a reserved id', async () => {
    const ctx = await setup()
    const children = new StructuredChildren(ctx)
    const reservation = children.reserve(schema)
    expect(reservation.attached()).toBe(false)

    const other = await announce(ctx, brandString<SessionId>('unreserved-child'))
    const child = await announce(ctx, reservation.childId)

    expect(reservation.attached()).toBe(true)
    expect(reservation.captured()).toBeUndefined()
    expect(toolNames(ctx, child.agent)).toContain(STRUCTURED_OUTPUT_TOOL)
    expect(toolNames(ctx, other.agent)).not.toContain(STRUCTURED_OUTPUT_TOOL)
    expect(ctx.tools.getAll(child.agent).find(tool => tool.name === STRUCTURED_OUTPUT_TOOL)?.parameters).toEqual(schema)
    expect(STRUCTURED_OUTPUT_INSTRUCTION).toContain(STRUCTURED_OUTPUT_TOOL)

    await child.dispose()
    await other.dispose()
  })

  it('stops attaching after release, and the child scope removes its registrations on disposal', async () => {
    const ctx = await setup()
    const children = new StructuredChildren(ctx)
    const released = children.reserve(schema)
    released.release()
    const late = await announce(ctx, released.childId)
    expect(released.attached()).toBe(false)
    expect(toolNames(ctx, late.agent)).not.toContain(STRUCTURED_OUTPUT_TOOL)
    await late.dispose()

    const reservation = children.reserve(schema)
    const child = await announce(ctx, reservation.childId)
    expect(toolNames(ctx, child.agent)).toContain(STRUCTURED_OUTPUT_TOOL)
    await child.dispose()
    expect(ctx.tools.getAll().map(tool => tool.name)).not.toContain(STRUCTURED_OUTPUT_TOOL)
  })

  it('stops attaching once the owning scope is disposed', async () => {
    const ctx = await setup()
    let children!: StructuredChildren
    const owner = await ctx.plugin((scope: Context) => { children = new StructuredChildren(scope) })
    const reservation = children.reserve(schema)
    await owner.dispose()
    const child = await announce(ctx, reservation.childId)
    expect(reservation.attached()).toBe(false)
    expect(toolNames(ctx, child.agent)).not.toContain(STRUCTURED_OUTPUT_TOOL)
    await child.dispose()
  })
})
