// Direct user/fork title assignments cite no prompts; automatic titles do.
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as SessionTitleInvariantCompanion from '@deepseek-ai/dsh-session-title/invariant'
import InvariantRegistry, { InvariantError } from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(SessionTitleInvariantCompanion)
  return ctx
}

describe('session-title source invariant', () => {
  it('accepts cited automatic titles and citation-free direct assignments', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('title-invariant-valid'))
    expect(() => {
      session.append('session/title', { title: 'auto', messageSeqs: [1], source: { kind: 'fallback' } })
      session.append('session/title', { title: 'named', messageSeqs: [], source: { kind: 'user' } })
    }).not.toThrow()
    const child = ctx.sessions.fork(session, undefined, SessionId('title-invariant-valid-child'))
    expect(() => {
      child.append('session/title', { title: 'forked', messageSeqs: [], source: { kind: 'fork' } })
    }).not.toThrow()
  })

  it('rejects citation-free automatic titles and cited direct assignments', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('title-invariant-invalid'))
    expect(() => {
      session.append('session/title', { title: 'auto', messageSeqs: [], source: { kind: 'fallback' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-session-title',
    }))
    expect(() => {
      session.append('session/title', { title: 'named', messageSeqs: [1], source: { kind: 'user' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-session-title',
    }))
    expect(() => {
      session.append('session/title', { title: 'forked', messageSeqs: [1], source: { kind: 'fork' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-session-title',
    }))
    expect(session.seq).toBe(0)
  })

  it('accepts fork provenance exactly once on a canonical seeded child', async () => {
    const ctx = await setup()
    const parent = ctx.sessions.create(SessionId('title-invariant-fork-parent'))
    parent.append('session/title', { title: 'Parent', messageSeqs: [], source: { kind: 'user' } })
    const child = ctx.sessions.fork(parent, undefined, SessionId('title-invariant-fork-child'))

    child.append('session/title', { title: 'Parent (1)', messageSeqs: [], source: { kind: 'fork' } })
    expect(() => {
      child.append('session/title', { title: 'Parent (2)', messageSeqs: [], source: { kind: 'fork' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-session-title',
    }))
  })

  it('rejects fork provenance on roots, forged lineage, and seeds without a title', async () => {
    const ctx = await setup()
    const root = ctx.sessions.create(SessionId('title-invariant-root-fork'))
    expect(() => {
      root.append('session/title', { title: 'Root', messageSeqs: [], source: { kind: 'fork' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({ code: 'INVARIANT' }))

    const forged = ctx.sessions.create(SessionId('title-invariant-forged-fork'), {
      meta: { parentSession: root.id, seedLength: 1 },
    })
    expect(() => {
      forged.append('session/title', { title: 'Forged', messageSeqs: [], source: { kind: 'fork' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({ code: 'INVARIANT' }))

    const emptyChild = ctx.sessions.fork(root, undefined, SessionId('title-invariant-empty-child'))
    expect(() => {
      emptyChild.append('session/title', { title: 'No seed title', messageSeqs: [], source: { kind: 'fork' } })
    }).toThrow(expect.objectContaining<Partial<InvariantError>>({ code: 'INVARIANT' }))
  })
})
