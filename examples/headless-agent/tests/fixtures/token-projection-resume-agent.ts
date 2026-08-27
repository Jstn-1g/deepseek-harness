/**
 * Loader fixture that resumes the non-negative token-projection session.
 * @module token-projection-resume-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'

/** Fixture plugin name. */
export const name = 'token-projection-resume-agent'
/** Services that must settle before the fixture publishes the resumed agent. */
export const inject = ['agents', 'agentLoop', 'sessionPersistence', 'sessionProjections', 'tokenMeter']

/**
 * Resume the seeded session and bind its handle to this fixture's lifetime.
 * @param ctx - settled agent, persistence, and projection services.
 * @returns after the resumed agent is published.
 */
export async function apply(ctx: Context): Promise<void> {
  const handle = await ctx.agents.resume({
    resumeSessionId: SessionId('token-projection-recovery'),
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
  })
  ctx.effect(() => () => handle.dispose(), 'token-projection-resume-agent.handle')
}
