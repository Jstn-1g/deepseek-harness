import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-title'

export const name = 'fork-title-source-snapshot-producer'
export const inject = ['sessions', 'sessionTitle']

/**
 * Create a canonical seeded child after the SDK-owned parent turn closes, then
 * ask the real title service to deduplicate its inherited title. Ordinary fork
 * creation remains outside the public SDK request map; this fixture owns only
 * the carrier contract required for every SessionEventMap payload expansion.
 * @param ctx - test composition context carrying the live session event bus.
 */
export function apply(ctx: Context): void {
  const produced = new Set<string>()
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end'
      || session.header.parentSession !== undefined
      || produced.has(session.id)) return
    produced.add(session.id)
    const child = ctx.sessions.fork(session)
    const accepted = ctx.sessionTitle.increaseForkTitle(child)
    if (accepted === undefined) {
      throw new Error('fork-title source snapshot producer found no inherited seed title')
    }
  })
}
