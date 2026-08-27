/** Deterministic Loader fixture for the goal/subagent/Jobs scheduling envelope. */

import type { Context } from '@deepseek-ai/cordis'
import {
  CallId,
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

const OFF = ReasoningEffortId('off')
const START_DELAY_MS = 80
const RESULT_DELAY_MS = 80
const DISPOSE_DELAY_MS = 80
let childDisposed = false
let requestCount = 0

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function messageText(options: GenerateOptions): string {
  return options.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Script one direct-human turn followed by the eventual automatic goal round. */
class SchedulingAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model,
      reasoning: { efforts: [{ id: OFF, name: 'Off' }], defaultEffort: OFF },
    }
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    requestCount += 1
    const prompt = messageText(options)
    if (prompt.includes('<goal_round>')) {
      const result = childDisposed
        ? 'GOAL_REQUEST_AFTER_CHILD_DISPOSAL'
        : 'INVALID_GOAL_REQUEST_DURING_CHILD_LIFECYCLE'
      yield* textChunks(result)
      return
    }
    if (requestCount === 1) {
      const calls = [
        {
          id: CallId('loader-create-goal'),
          name: 'create_goal',
          arguments: JSON.stringify({
            objective: 'Prove the automatic round waits for the complete child lifecycle',
            max_goal_rounds: 1,
          }),
        },
        {
          id: CallId('loader-start-child'),
          name: 'subagent',
          arguments: JSON.stringify({
            description: 'delayed child lifecycle',
            prompt: 'Return the deterministic fixture result.',
            run_in_background: true,
          }),
        },
      ]
      for (const [index, call] of calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', ...call } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* textChunks(childDisposed ? 'BACKGROUND_CHILD_NOTICE_AFTER_DISPOSAL' : 'PARENT_IDLE_WITH_CHILD_ACTIVE')
  }
}

export const name = 'goal-subagent-loader-fixture'
export const inject = ['llm', 'subagents']

/** Register the scripted adapter and a provider with all three lifecycle delays. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['goal-subagent-fixture'], new SchedulingAdapter())
  ctx.subagents.registerProvider({
    name: 'delayed-fixture',
    capabilities: {
      outputSchema: false,
      depthLimit: false,
      toolFilter: false,
      persona: false,
    },
    inheritsParentContext: false,
    async start() {
      await delay(START_DELAY_MS)
      return {
        id: SessionId('loader-delayed-child'),
        localAgent: undefined,
        result: delay(RESULT_DELAY_MS).then(() => ({
          output: [{ type: 'text' as const, text: 'DELAYED_CHILD_RESULT' }],
          stopReason: 'completed' as const,
        })),
        async dispose() {
          await delay(DISPOSE_DELAY_MS)
          childDisposed = true
        },
      }
    },
  })
}
