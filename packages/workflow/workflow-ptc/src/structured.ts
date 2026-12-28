/**
 * Structured output for workflow children. `agent(prompt, { schema })` reserves the child's
 * Session id before the subagent seam creates it; when that local child agent is announced,
 * its own scope receives the capture tool, prompt instruction, terminal guard, and
 * authoritative result capture. Contributions live on the child's scope, so concurrent
 * children do not interact and disposal leaves no residue.
 *
 * Capture commits only after the authoritative `tools/result` succeeds; PTC mode capture also
 * waits for the enclosing `run_code` result. The terminal result marker and monotonic tool
 * guard prevent later calls from reopening a completed structured run.
 * @module @deepseek-ai/dsh-workflow-ptc/structured
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolArgsError, validateJsonSchemaValue, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/** The model-facing tool name a structured child must call to finish. */
export const STRUCTURED_OUTPUT_TOOL = 'structured_output'

/** Prompt position of the instruction: between deliverable file references (9000) and the harness source (10000). */
export const STRUCTURED_OUTPUT_SECTION_ORDER = 9900

/**
 * The instruction registered as the child's trailing scoped prompt section:
 * the demand travels with the tool, as ordinary prompt state of exactly one agent.
 */
export const STRUCTURED_OUTPUT_INSTRUCTION
  = 'When you have your final answer, you MUST report it by calling the '
    + `\`${STRUCTURED_OUTPUT_TOOL}\` tool with arguments matching its parameter schema exactly. `
    + 'Do not finish with a plain text answer: only the tool call counts as your result.'

/** Failure codes of the structured-output capture tool. */
export type StructuredOutputErrorCode =
  /** `structured_output` was called while accepted input is still pending. */
  | 'STRUCTURED_OUTPUT_PENDING_INPUT'
  /** The child agent scope has no system-prompt service to carry the instruction. */
  | 'STRUCTURED_OUTPUT_UNAVAILABLE'

/** A failure to attach or run the capture tool; inside the tool the model sees it as an error result. */
export class StructuredOutputError extends HarnessError {
  declare readonly code: StructuredOutputErrorCode

  /**
   * @param message - the model-facing failure text.
   * @param code - the machine-routable failure class.
   */
  constructor(message: string, code: StructuredOutputErrorCode) {
    super(message, code)
  }
}

/** One structured run's live handle: read the captured value once the child settles. */
export interface StructuredAttachment {
  /**
   * Input stays closed from capture staging through its final result, including
   * an enclosing PTC execution. A failed result discards its capture and reopens input.
   * @returns whether the activation can accept another message.
   */
  acceptsInput(): boolean
  /**
   * The captured value, once the child called the tool with valid arguments
   * and the authoritative final tool result accepted that call.
   * @returns the committed value, or undefined while none was accepted.
   */
  captured(): { value: unknown } | undefined
}

/**
 * Attach the scoped capture tool, instruction, and enforcement to a child agent's scope.
 * Child disposal removes every registration.
 * @param childCtx - the child agent's scope context (`agent.ctx`).
 * @param schema - the trusted, already-asserted schema subset to enforce (see
 *   `assertObjectJsonSchema` in dsh-tools).
 * @param canComplete - whether accepted input has been processed.
 * @returns the attachment handle (read `captured()` after the child settles).
 */
export function attachStructuredRuntime(
  childCtx: Context,
  schema: ObjectJsonSchema,
  canComplete: () => boolean,
): StructuredAttachment {
  /**
   * Validated values staged by the capture tool body, awaiting THEIR OWN
   * authoritative `tools/result` notification. The execution object's identity
   * uniquely identifies a trip through the pipeline: adapter call ids may
   * repeat across steps, but another execution can never reach this Map
   * entry. The final notification always deletes its own stage, whether the
   * result succeeded or failed.
   */
  const staged = new Map<ToolExecution, { value: unknown }>()
  /** Successful nested capture waiting for its enclosing transport to commit. */
  let pending: { parent: NonNullable<ToolExecution['parent']>['token']; value: unknown } | undefined
  let captured: { value: unknown } | undefined

  const schemaEntry: ToolSchema = {
    name: STRUCTURED_OUTPUT_TOOL,
    description:
      'Report your final structured result. Call this exactly once, when your answer is complete; '
      + 'the arguments must match this tool\'s parameter schema exactly.',
    parameters: { ...schema },
  }

  childCtx.tools.register({
    ...schemaEntry,
    host: 'independent',
    output: {
      schema: {
        type: 'object',
        properties: { recorded: { type: 'boolean', const: true } },
        required: ['recorded'],
        additionalProperties: false,
      },
      render: () => [{ type: 'text', text: 'Structured output recorded.' }],
    },
    execute(args: unknown, exec: ToolRunContext): Promise<{ recorded: true }> {
      const violations = validateJsonSchemaValue(schema, args)
      // ToolArgsError → isError result with INVALID_ARGS: the model retries
      // within the same turn, exactly like a schema-validated defineTool call.
      if (violations.length > 0) throw new ToolArgsError(violations)
      if (!canComplete()) {
        throw new StructuredOutputError('Process pending messages before submitting structured output.', 'STRUCTURED_OUTPUT_PENDING_INPUT')
      }
      // Two-phase commit, keyed by THIS execution: later transformable
      // waterfalls may still turn the success into an error. ToolRuntime has
      // already frozen model-bound arguments at the actual input boundary.
      staged.set(exec, { value: args })
      exec.concludeTurn()
      return Promise.resolve({ recorded: true })
    },
  })

  // An Agent scope need not declare the prompt service among its injections.
  const systemPrompt = childCtx.get('systemPrompt')
  if (systemPrompt === undefined) {
    throw new StructuredOutputError('structured output requires the system-prompt service in the child agent scope', 'STRUCTURED_OUTPUT_UNAVAILABLE')
  }
  systemPrompt.section({
    name: `tool:${STRUCTURED_OUTPUT_TOOL}`,
    order: STRUCTURED_OUTPUT_SECTION_ORDER,
    text: STRUCTURED_OUTPUT_INSTRUCTION,
  })

  // Terminal WITHIN the step. Guards run after the whole pre-execute
  // waterfall and compose monotonically (deny or abstain, never allow), so a
  // later prepended listener cannot resurrect dispatch. Calls that precede
  // capture in the same response remain untouched.
  childCtx.tools.guard(exec => captured === undefined && pending === undefined
    ? undefined
    : `structured output already recorded: the run is complete, so \`${exec.name}\` is not executed`)

  // The capture COMMIT observes the immutable, authoritative result after the
  // complete pipeline and outer error normalization. This notification cannot
  // transform the outcome, so there is no wrapper outside the commit verdict.
  childCtx.on('tools/result', function (this: unknown, exec, result) {
    if (exec.name === STRUCTURED_OUTPUT_TOOL) {
      const entry = staged.get(exec)
      if (entry === undefined) return
      staged.delete(exec)
      if (result.isError) return
      if (exec.parent === undefined) {
        /* v8 ignore else -- sequential agent-loop dispatch lets the guard block every later supported call */
        if (captured === undefined) captured = { value: entry.value }
      } else {
        /* v8 ignore else -- PTC mode serializes sub-dispatches, so the guard blocks every later supported call */
        if (captured === undefined && pending === undefined) {
          pending = { parent: exec.parent.token, value: entry.value }
        }
      }
      return
    }
    if (pending?.parent !== exec.token) return
    const entry = pending
    pending = undefined
    if (result.isError) return
    /* v8 ignore else -- PTC mode serializes outer executions, so the guard blocks every later supported call */
    if (captured === undefined) captured = { value: entry.value }
  })

  return {
    captured: () => captured,
    acceptsInput: () => staged.size === 0 && pending === undefined && captured === undefined,
  }
}

/** One reserved structured child: its Session id and, once created, its capture. */
export interface StructuredReservation {
  /** The Session id to pass as the activation's `childId`. */
  readonly childId: SessionId
  /** @returns whether a local child agent with {@link childId} was created and received the capture tool. */
  attached(): boolean
  /** @returns the first committed structured value of the child, or undefined while none was accepted. */
  captured(): { value: unknown } | undefined
  /** Stop attaching to later agents with this id; existing registrations unwind with the child. */
  release(): void
}

/**
 * Engine-owned table of reserved structured children. It listens for agent creation on the
 * engine scope and attaches the capture runtime to each agent whose id was reserved, including
 * an agent the runtime re-creates under the same id while the reservation is held.
 */
export class StructuredChildren {
  private readonly reserved = new Map<SessionId, { schema: ObjectJsonSchema; attachments: StructuredAttachment[] }>()

  /** @param ctx - the engine scope whose disposal stops attaching. */
  constructor(ctx: Context) {
    ctx.on('agent/created', ({ agent }) => {
      const entry = this.reserved.get(agent.id)
      if (entry !== undefined) entry.attachments.push(attachToAgent(agent, entry.schema))
      return undefined
    })
  }

  /**
   * Reserve a fresh child Session id for one structured `agent()` call.
   * @param schema - the trusted, already-asserted output schema.
   * @returns the reservation; the caller releases it when the child is disposed.
   */
  reserve(schema: ObjectJsonSchema): StructuredReservation {
    const childId = brandString<SessionId>(randomUUID())
    const entry = { schema, attachments: [] as StructuredAttachment[] }
    this.reserved.set(childId, entry)
    return {
      childId,
      attached: () => entry.attachments.length > 0,
      captured: () => entry.attachments.find(attachment => attachment.captured() !== undefined)?.captured(),
      release: () => { if (this.reserved.get(childId) === entry) this.reserved.delete(childId) },
    }
  }
}

function attachToAgent(agent: Agent, schema: ObjectJsonSchema): StructuredAttachment {
  return attachStructuredRuntime(agent.ctx, schema, () =>
    agent.inbox.nextStep.length === 0
    && agent.inbox.nextTurn.length === 0,
  )
}
