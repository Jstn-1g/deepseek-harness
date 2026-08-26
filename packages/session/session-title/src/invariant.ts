/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-session-title`.
 * @module @deepseek-ai/dsh-session-title/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-session-title'

/** Cordis companion plugin name. */
export const name = 'session-title-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * Durable title-source invariant: automatic titles cite at least one human
 * `user/message` seq, while direct user and fork assignments cite none.
 * Provider revisions are validated by the service before their append; this
 * checks the durable relationship every appended `session/title` event must
 * keep, whichever writer produced it.
 */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  // internal/dispatch interception rejects the append before publication
  // (the session/event listener would only observe the already-committed log).
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (event.type !== 'session/title') return
    const { source, messageSeqs } = event.data
    const direct = source.kind === 'user' || source.kind === 'fork'
    if ((messageSeqs.length === 0) !== direct) {
      const requirement = direct ? 'cite no message seqs' : 'cite at least one message seq'
      fail(`session/title event ${String(event.seq)} with source "${source.kind}" must ${requirement}; got ${String(messageSeqs.length)}`)
    }
    if (source.kind !== 'fork') return
    const seedLength = session.header.seedLength
    const seededTitle = seedLength !== undefined && session.events.some(candidate =>
      candidate.type === 'session/title' && candidate.seq < seedLength,
    )
    const laterTitle = seedLength !== undefined && session.events.some(candidate =>
      candidate.type === 'session/title' && candidate.seq >= seedLength,
    )
    if (session.header.parentSession === undefined
      || seedLength === undefined
      || seedLength > session.firstLiveSeq
      || event.seq < seedLength
      || !seededTitle
      || laterTitle) {
      fail(`session/title event ${String(event.seq)} with source "fork" must be the first title written by a canonical seeded child`)
    }
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
