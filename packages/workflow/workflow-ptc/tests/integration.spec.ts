import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import PtcWorkflowEngine from '../src/index.ts'
import { STRUCTURED_OUTPUT_INSTRUCTION, STRUCTURED_OUTPUT_TOOL } from '../src/structured.ts'
import { mountPtcRuntime } from './setup.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

type Script = ConstructorParameters<typeof MockAdapter>[0]

async function setup(script: Script) {
  const ctx = new Context()
  const adapter = new MockAdapter(script)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const { cwd } = await mountPtcRuntime(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(spawn, { providerName: 'spawn' })
  await ctx.plugin(PtcWorkflowEngine, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await createTestAgent(ctx, brandString<SessionId>('parent'), { provider: 'mock', model: 'mock' }, { cwd })
  return { ctx, parent, adapter }
}

describe('dsh-workflow-ptc over the real in-process stack', () => {
  it('runs a two-stage workflow: a plain child, then a schema child through the structured runtime', async () => {
    const { ctx, parent } = await setup([
      textResponse('the file list is a.ts'),
      toolCallResponse('c1', STRUCTURED_OUTPUT_TOOL, { verdict: 'real', confidence: 0.9 }),
    ])
    const childIds: string[] = []
    const parentFollowup = vi.spyOn(parent, 'followup')
    const parentSteer = vi.spyOn(parent, 'steer')
    const published = new Set<string>()
    ctx.on('subagent/start', (child) => { published.add(child.id) })
    ctx.on('workflow/agent-start', (_info, agent) => {
      expect(published.has(agent.childId)).toBe(true)
      childIds.push(agent.childId)
    })
    const run = ctx.workflowEngine.start({
      meta: { name: 'integration', description: 'plain + structured children' },
      script: `phase('Read')
const prose = await agent('read the repo')
phase('Judge')
const judged = await agent('judge: ' + prose, {
  schema: { type: 'object', properties: { verdict: { type: 'string', enum: ['real', 'bogus'] }, confidence: { type: 'number' } }, required: ['verdict'] },
})
return { prose, verdict: judged.verdict, confidence: judged.confidence }`,
      parent,
    })
    const result = await run.result
    expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
    expect(result.value).toEqual({ prose: 'the file list is a.ts', verdict: 'real', confidence: 0.9 })
    expect(result.agentsStarted).toBe(2)
    await run.dispose()
    expect(parentFollowup).not.toHaveBeenCalled()
    expect(parentSteer).not.toHaveBeenCalled()
    expect(parent.session.snapshotEvents()
      .filter(event => event.type === 'subagent/catalog')
      .map(event => ({ id: event.data.childId, mode: event.data.mode })))
      .toEqual(childIds.map(id => ({ id, mode: 'continuable' })))
    // Both children were disposed to quiescence — no live child agents remain.
    expect(childIds.length).toBe(2)
    for (const childId of childIds) {
      expect(ctx.agents.get(brandString<SessionId>(childId))).toBeUndefined()
    }
  })

  it('a child that fails against its schema (nudges exhausted) reaches the script as null', async () => {
    const { ctx, parent } = await setup([
      textResponse('prose only'),
      textResponse('still prose after the nudge'),
    ])
    const run = ctx.workflowEngine.start({
      meta: { name: 'null-path', description: 'schema failure maps to null' },
      script: `const judged = await agent('judge it', { schema: { type: 'object', properties: { v: { type: 'string' } } } })
return { got: judged === null ? 'null' : 'value' }`,
      parent,
    })
    const result = await run.result
    expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
    expect(result.value).toEqual({ got: 'null' })
    await run.dispose()
  })

  it('offers structured_output only to the schema child, with the schema as its parameters and its instruction in the system prompt', async () => {
    const schema = { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] }
    const { ctx, parent, adapter } = await setup([
      textResponse('plain answer'),
      toolCallResponse('c1', STRUCTURED_OUTPUT_TOOL, { v: 'x' }),
    ])
    const run = ctx.workflowEngine.start({
      meta: { name: 'tool-scope', description: 'structured tool scoping' },
      script: `const plain = await agent('plain')
const judged = await agent('judge', { schema: ${JSON.stringify(schema)} })
return { plain, v: judged.v }`,
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
      expect(result.value).toEqual({ plain: 'plain answer', v: 'x' })
      const toolNames = adapter.requests.map(request => (request.tools ?? []).map(tool => tool.name))
      expect(toolNames).toHaveLength(2)
      expect(toolNames[0]).not.toContain(STRUCTURED_OUTPUT_TOOL)
      expect(toolNames[1]).toContain(STRUCTURED_OUTPUT_TOOL)
      expect(adapter.requests[1]!.tools!.find(tool => tool.name === STRUCTURED_OUTPUT_TOOL)!.parameters).toEqual(schema)
      const systemText = (request: (typeof adapter.requests)[number]): string => JSON.stringify(request.messages[0])
      expect(systemText(adapter.requests[0]!)).not.toContain(STRUCTURED_OUTPUT_INSTRUCTION)
      expect(systemText(adapter.requests[1]!)).toContain(STRUCTURED_OUTPUT_INSTRUCTION)
    } finally {
      await run.dispose()
    }
  })

  it('lets the child retry in the same turn after arguments that violate the schema, and ends the turn on capture', async () => {
    const { ctx, parent, adapter } = await setup([
      toolCallResponse('c1', STRUCTURED_OUTPUT_TOOL, { v: 5 }),
      toolCallResponse('c2', STRUCTURED_OUTPUT_TOOL, { v: 'ok' }),
    ])
    const run = ctx.workflowEngine.start({
      meta: { name: 'retry', description: 'invalid then valid structured output' },
      script: "return await agent('judge', { schema: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] } })",
      parent,
    })
    try {
      const result = await run.result
      expect(result.stopReason, result.error?.split('\n')[0]).toBe('completed')
      expect(result.value).toEqual({ v: 'ok' })
      expect(adapter.requests).toHaveLength(2)
    } finally {
      await run.dispose()
    }
  })

  it('pairs published children with workflow progress after a progress burst', async () => {
    const { ctx, parent } = await setup([textResponse('child complete')])
    const logs: string[] = []
    const published = new Set<string>()
    const starts: string[] = []
    ctx.on('subagent/start', (child) => { published.add(child.id) })
    ctx.on('workflow/log', (_info, message) => { logs.push(message) })
    ctx.on('workflow/agent-start', (_info, child) => {
      expect(published.has(child.childId)).toBe(true)
      starts.push(child.childId)
    })
    const run = ctx.workflowEngine.start({
      meta: { name: 'progress-burst', description: 'ordered progress and child visibility' },
      script: 'for (let index = 0; index < 200; index++) log(String(index)); return await agent("finish")',
      parent,
    })
    try {
      await expect(run.result).resolves.toMatchObject({ value: 'child complete', stopReason: 'completed', agentsStarted: 1 })
      expect(logs).toEqual(Array.from({ length: 200 }, (_, index) => String(index)))
      expect(starts).toHaveLength(1)
      expect(ctx.agents.get(brandString<SessionId>(starts[0]!))).toBeUndefined()
    } finally {
      await run.dispose()
    }
  })
})
