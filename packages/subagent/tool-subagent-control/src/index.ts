/**
 * The globally named `send_message`, pending-message, and `interrupt_agent`
 * tools: thin model-facing adapters over `ctx.subagents`. They perform no
 * lifecycle routing of their own — residency, cold resume, queue authority,
 * and interrupt authorization belong to the subagent service — and they live
 * apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents']

/** Maximum Unicode code points exposed for one pending-message preview. */
const PREVIEW_CODE_POINTS = 160
const DEFAULT_PENDING_LIMIT = 20
const MAX_PENDING_LIMIT = 100

interface PendingPageRequest {
  readonly offset?: number
  readonly limit?: number
}

/** Validate and default one snapshot-relative pending-message page request. */
function resolvePendingPage(request: PendingPageRequest): { offset: number; limit: number } {
  const offset = request.offset ?? 0
  const limit = request.limit ?? DEFAULT_PENDING_LIMIT
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('list_pending_messages offset must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PENDING_LIMIT) {
    throw new Error(`list_pending_messages limit must be a safe integer from 1 to ${MAX_PENDING_LIMIT}`)
  }
  return { offset, limit }
}

/** Render a bounded single-line preview without exposing non-text payload bytes. */
function previewContent(content: readonly ContentBlock[]): string {
  const joined = content.map((block) => {
    if (block.type === 'text') return block.text
    if (block.type === 'image') return '[image]'
    return `[${(block as { type: string }).type}]`
  }).join(' ').replace(/\s+/gu, ' ').trim()
  const value = joined || '(no text)'
  const points = Array.from(value)
  if (points.length <= PREVIEW_CODE_POINTS) return value
  return `${points.slice(0, PREVIEW_CODE_POINTS - 1).join('')}…`
}

/**
 * Register the parent-to-child delivery, pending-message, and interrupt tools.
 * @param ctx - context carrying the tool registry and subagent service.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'send_message',
    description:
      'Send a message to a background subagent by its subagent id, continuing the same conversation. It '
      + 'becomes the subagent\'s next turn: if it is still working, the message waits until its current turn '
      + 'finishes, so it cannot redirect work already underway. This call returns no answer from the '
      + 'subagent — only confirmation that the message was delivered — so use it to give it more work. A '
      + 'failure means the message was NOT delivered.',
    parameters: {
      subagent_id: {
        type: 'string',
        required: true,
        description: 'The subagent id returned when the background subagent was started.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the subagent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message queued as the next turn for subagent ${args.subagent_id}`,
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        // Parent authority requires an exact live calling agent.
        throw new Error('send_message requires a calling agent (exec.agent was undefined)')
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const messageId = await ctx.subagents.followup(
        parent,
        SessionId(args.subagent_id),
        message,
        {
          source: { kind: 'coordinator', form: 'relay', senderSessionId: parent.id },
          signal: exec.signal,
        },
      )
      return { messageId }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'list_pending_messages',
    description:
      'List messages you queued for one direct background subagent through send_message that have not '
      + 'started yet. The result is a FIFO snapshot of stable message ids and bounded text previews. It '
      + 'does not show the subagent\'s current turn, initial task, injected context, or internal notices, and '
      + 'it never resumes a non-resident subagent; that state is reported as unavailable instead of an empty '
      + 'queue. Pages are snapshot-relative, so relist after any mutation. A listed message may start before '
      + 'a later cancellation call.',
    parameters: {
      subagent_id: {
        type: 'string',
        required: true,
        description: 'The direct subagent id returned when the background subagent was started.',
      },
      offset: {
        type: 'integer',
        default: 0,
        description: 'Zero-based FIFO offset for this snapshot; defaults to 0.',
      },
      limit: {
        type: 'integer',
        default: DEFAULT_PENDING_LIMIT,
        description: `Maximum messages to return, from 1 to ${MAX_PENDING_LIMIT}; defaults to ${DEFAULT_PENDING_LIMIT}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messages: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                messageId: { type: 'string', required: true },
                preview: { type: 'string', required: true },
              },
            },
          },
          total: { type: 'integer', required: true },
          nextOffset: { type: 'integer' },
        },
      },
      render: (args, page) => {
        const rows = page.messages.map(message => `${message.messageId} — ${message.preview}`)
        const pageStatus = page.nextOffset === undefined
          ? `(total: ${page.total})`
          : `(total: ${page.total}; next offset: ${page.nextOffset})`
        return [{
          type: 'text',
          text: rows.length === 0
            ? `(no messages at offset ${args.offset ?? 0}; total: ${page.total})`
            : `${rows.join('\n')}\n${pageStatus}`,
        }]
      },
    },
    execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        throw new Error('list_pending_messages requires a calling agent (exec.agent was undefined)')
      }
      const page = resolvePendingPage(args)
      const pending = ctx.subagents.listPendingFollowups(parent, SessionId(args.subagent_id))
      const messages = pending.slice(page.offset, page.offset + page.limit).map(message => ({
        messageId: message.messageId,
        preview: previewContent(message.content),
      }))
      const next = page.offset + messages.length
      return Promise.resolve({
        messages,
        total: pending.length,
        ...(next < pending.length ? { nextOffset: next } : {}),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cancel_pending_message',
    description:
      'Cancel one message you queued through send_message for a direct background subagent, but only if '
      + 'it has not started. This never interrupts the current turn and never removes the subagent\'s own '
      + 'context or notices. The result is cancelled=false when the message was already claimed, already '
      + 'cancelled, or unknown on a live child. A non-resident child is reported as unavailable rather than '
      + 'not pending; use interrupt_agent separately for active work.',
    parameters: {
      subagent_id: {
        type: 'string',
        required: true,
        description: 'The direct subagent id that owns the pending message.',
      },
      message_id: {
        type: 'string',
        required: true,
        description: 'A pending message id returned by list_pending_messages.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cancelled: { type: 'boolean', required: true },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.cancelled
          ? `cancelled pending message ${args.message_id} for subagent ${args.subagent_id}`
          : `message ${args.message_id} was no longer pending for subagent ${args.subagent_id}`,
      }],
    },
    execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        throw new Error('cancel_pending_message requires a calling agent (exec.agent was undefined)')
      }
      const cancelled = ctx.subagents.cancelPendingFollowup(
        parent,
        SessionId(args.subagent_id),
        MessageId(args.message_id),
      )
      return Promise.resolve({ cancelled })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interrupt_agent',
    description:
      'Request cancellation of a background agent\'s current turn by its agent id. The target may be your '
      + 'direct child or a deeper agent created under you. Only the current turn stops: messages already '
      + 'queued for the agent stay parked until a later send_message, agents it started keep running, and '
      + 'the agent itself stays available for follow-ups. This call returns as soon as the stop request is '
      + 'accepted, so the target may keep running briefly; interrupting an agent that already finished is '
      + 'an accepted no-op.',
    parameters: {
      agent_id: {
        type: 'string',
        required: true,
        description: 'The agent id of the running agent to interrupt.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for agent ${args.agent_id}`,
      }],
    },
    execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new Error('interrupt_agent requires a calling agent (exec.agent was undefined)')
      }
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      ctx.subagents.interrupt(SessionId(args.agent_id), { kind: 'ancestor', agent: caller })
      return Promise.resolve({ accepted: true })
    },
  }))
}
