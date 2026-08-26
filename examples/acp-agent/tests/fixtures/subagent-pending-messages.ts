import type { Context } from '@deepseek-ai/cordis'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'

export const name = 'subagent-pending-messages'
export const inject = ['agents', 'subagents']

const PLACEHOLDER_CHILD_ID = SessionId('33333333-3333-4333-8333-333333333333')
const CANCEL_MESSAGE_ID = MessageId('44444444-4444-4444-8444-444444444444')
const KEEP_MESSAGE_ID = MessageId('55555555-5555-4555-8555-555555555555')

/**
 * Fence one real continuable child while the authored parent exercises the
 * assembled pending-message tools. Stable fixture ids are translated only at
 * this snapshot seam: the manager still lists and cancels the live inbox's
 * minted message identities.
 */
export function apply(ctx: Context): void {
  const controlsComplete = Promise.withResolvers<undefined>()
  const parentTurnClosed = Promise.withResolvers<undefined>()
  const aliases = new Map<MessageId, MessageId>()
  let realChildId: SessionId | undefined
  let followupCount = 0
  let listCount = 0

  const subagents = ctx.subagents
  const followup = subagents.followup.bind(subagents)
  const listPendingFollowups = subagents.listPendingFollowups.bind(subagents)
  const cancelPendingFollowup = subagents.cancelPendingFollowup.bind(subagents)
  const mapChild = (childId: SessionId): SessionId => childId === PLACEHOLDER_CHILD_ID
    && realChildId !== undefined ? realChildId : childId
  const aliasFor = (messageId: MessageId): MessageId => {
    for (const [alias, real] of aliases) {
      if (real === messageId) return alias
    }
    return messageId
  }

  subagents.followup = async (parent, childId, content, options) => {
    const mappedChild = mapChild(childId)
    const messageId = await followup(parent, mappedChild, content, options)
    if (childId !== PLACEHOLDER_CHILD_ID || mappedChild === PLACEHOLDER_CHILD_ID) return messageId
    const alias = followupCount === 0 ? CANCEL_MESSAGE_ID : KEEP_MESSAGE_ID
    followupCount += 1
    if (followupCount > 2) throw new Error('pending-message snapshot accepted an unexpected third follow-up')
    aliases.set(alias, messageId)
    return alias
  }

  subagents.listPendingFollowups = (parent, childId) => {
    const pending = listPendingFollowups(parent, mapChild(childId))
    if (childId !== PLACEHOLDER_CHILD_ID) return pending
    listCount += 1
    const expected = listCount === 1 ? 2 : 1
    if (listCount > 2 || pending.length !== expected) {
      throw new Error(`pending-message snapshot list #${listCount} expected ${expected} rows, got ${pending.length}`)
    }
    if (listCount === 2) controlsComplete.resolve(undefined)
    return pending.map(message => ({ ...message, messageId: aliasFor(message.messageId) }))
  }

  subagents.cancelPendingFollowup = (parent, childId, messageId) => {
    const realMessageId = aliases.get(messageId)
    if (messageId === CANCEL_MESSAGE_ID && realMessageId === undefined) {
      throw new Error('pending-message snapshot cancellation did not resolve the live message id')
    }
    const cancelled = cancelPendingFollowup(
      parent,
      mapChild(childId),
      realMessageId ?? messageId,
    )
    if (messageId === CANCEL_MESSAGE_ID && !cancelled) {
      throw new Error('pending-message snapshot failed to cancel the live pending message')
    }
    return cancelled
  }

  ctx.effect(() => () => {
    subagents.followup = followup
    subagents.listPendingFollowups = listPendingFollowups
    subagents.cancelPendingFollowup = cancelPendingFollowup
    controlsComplete.resolve(undefined)
    parentTurnClosed.resolve(undefined)
  }, 'subagent pending-message snapshot mapping')

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    if (agent.session.header.parentSession !== undefined && realChildId === undefined) {
      realChildId = agent.id
    }
  })
  ctx.on('session/event', (session, event) => {
    if (session.header.parentSession !== undefined || event.type !== 'turn/end') return
    if (event.data.turn === 1) parentTurnClosed.resolve(undefined)
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (agent.session.header.parentSession === undefined) return next()
    await Promise.all([controlsComplete.promise, parentTurnClosed.promise])
    return next()
  })
}
