// SessionTitleService.rename: user-source acceptance, normalization/rejection
// boundaries, and the pin (a user-sourced latest title schedules no automatic
// revision; explicit refresh stays the unpin).
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionTitleService, {
  SessionTitleProviderId,
  foldSessionTitle,
  type SessionTitleProviderRequest,
} from '@deepseek-ai/dsh-session-title'

const CONFIG = {
  fallbackMaxWords: 5,
  fallbackMaxBytes: 40,
  maxTitleBytes: 40,
} as const

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

function appendHumanPrompt(session: ReturnType<Context['sessions']['create']>, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

describe('SessionTitleService.rename', () => {
  it('appends a normalized user-source title', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    const session = ctx.sessions.create(SessionId('rename-accept'))
    session.append('turn/start', { turn: 1 })
    appendHumanPrompt(session, 'Original prompt text')
    await settle()

    const accepted = ctx.sessionTitle.rename(session, '  Hand\tpicked   name  ')
    expect(accepted).toMatchObject({
      title: 'Hand picked name',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const event = session.events.findLast(item => item.type === 'session/title')
    expect(event?.data).toEqual({
      title: 'Hand picked name',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    // foldSessionTitle round-trips the third source kind.
    expect(foldSessionTitle(session.events)?.source).toEqual({ kind: 'user' })
  })

  it('rejects titles that normalize to empty and dead sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    const session = ctx.sessions.create(SessionId('rename-reject'))
    expect(() => ctx.sessionTitle.rename(session, '  [31m  ')).toThrow(/visible characters/)

    expect(() => ctx.sessionTitle.rename(Session.create(SessionId('detached')), 'name'))
      .toThrow(/not live in this store/)
  })

  it('pins the title: later user messages schedule no automatic revision; refresh unpins', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    const generate = vi.fn(async (request: SessionTitleProviderRequest) => ({
      title: 'Provider title',
      messageSeqs: request.messages.map(message => message.seq),
    }))
    ctx.sessionTitle.register({
      id: SessionTitleProviderId('pin-provider'),
      automatic: 'all-prompts',
      generate,
    })
    const session = ctx.sessions.create(SessionId('rename-pin'))
    session.append('turn/start', { turn: 1 })
    appendHumanPrompt(session, 'First prompt')
    await settle()
    ctx.sessionTitle.rename(session, 'Pinned by hand')

    // A later eligible prompt must schedule nothing while the pin stands.
    appendHumanPrompt(session, 'Second prompt after the pin')
    await settle()
    session.append('request/header', {
      header: { config: { provider: 'main-route', model: 'chat-model' } },
      reason: 'change',
    })
    await settle()
    expect(generate).not.toHaveBeenCalled()
    expect(ctx.sessionTitle.get(session)?.title).toBe('Pinned by hand')

    // Explicit refresh remains the deliberate unpin.
    const refreshed = await ctx.sessionTitle.refresh(session)
    expect(generate).toHaveBeenCalledOnce()
    expect(refreshed?.title).toBe('Provider title')
    expect(ctx.sessionTitle.get(session)?.source.kind).toBe('provider')
  })

  it('fallback-only refresh also unpins: the user title yields to a re-derived fallback', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    const session = ctx.sessions.create(SessionId('rename-unpin-fallback'))
    session.append('turn/start', { turn: 1 })
    appendHumanPrompt(session, 'Derivable prompt words')
    await settle()
    ctx.sessionTitle.rename(session, 'Pinned without provider')
    expect(ctx.sessionTitle.get(session)?.source.kind).toBe('user')

    const refreshed = await ctx.sessionTitle.refresh(session)
    expect(refreshed).toMatchObject({
      title: 'Derivable prompt words',
      source: { kind: 'fallback' },
    })
    // The pin is gone: the latest title is fallback-sourced, so the
    // onUserMessage pin check no longer skips scheduling.
    expect(ctx.sessionTitle.get(session)?.source.kind).toBe('fallback')
  })

  it('supersedes in-flight automatic generation: a late provider result cannot override the user title', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    // The provider parks on a test-held deferred so rename lands while its
    // generation is ACTIVE (not merely scheduled).
    let releaseProvider: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { releaseProvider = resolve })
    let aborted = false
    const generate = vi.fn(async (request: SessionTitleProviderRequest) => {
      request.signal.addEventListener('abort', () => { aborted = true })
      await gate
      return { title: 'Late provider title', messageSeqs: request.messages.map(message => message.seq) }
    })
    ctx.sessionTitle.register({
      id: SessionTitleProviderId('deferred-provider'),
      automatic: 'all-prompts',
      generate,
    })
    const session = ctx.sessions.create(SessionId('rename-supersede'))
    session.append('turn/start', { turn: 1 })
    appendHumanPrompt(session, 'Prompt that triggers generation')
    session.append('request/header', {
      header: { config: { provider: 'main-route', model: 'chat-model' } },
      reason: 'change',
    })
    await settle()
    expect(generate).toHaveBeenCalledOnce()

    ctx.sessionTitle.rename(session, 'User wins')
    expect(aborted).toBe(true)
    releaseProvider?.()
    await settle()
    // The released provider result must not append over the user title, and
    // the swallowed abort must not surface as an unhandled rejection.
    const latest = session.events.findLast(item => item.type === 'session/title')
    expect(latest?.data).toMatchObject({ title: 'User wins', source: { kind: 'user' } })
  })

  it('fallback-only refresh keeps the user title when no fallback is derivable', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    // A 3-byte fallback cap cannot hold the 4-byte emoji prompt: the
    // re-derived fallback is empty, so the pinned title survives the refresh.
    await ctx.plugin(SessionTitleService, { ...CONFIG, fallbackMaxBytes: 3 })
    const session = ctx.sessions.create(SessionId('rename-unpin-empty'))
    session.append('turn/start', { turn: 1 })
    appendHumanPrompt(session, '😀😀')
    await settle()
    ctx.sessionTitle.rename(session, 'Sticky emoji pin')

    const refreshed = await ctx.sessionTitle.refresh(session)
    expect(refreshed?.title).toBe('Sticky emoji pin')
    expect(ctx.sessionTitle.get(session)?.source.kind).toBe('user')
  })
})

describe('SessionTitleService.increaseForkTitle', () => {
  it.each([
    ['Roadmap', 40, 'Roadmap (1)'],
    ['Roadmap (9)', 40, 'Roadmap (10)'],
    ['计划（9）', 40, '计划（10）'],
    ['1234567890', 8, '1234 (1)'],
    ['A (9)', 5, 'A(10)'],
    ['计划（9）', 8, '（10）'],
  ])('increments %j within a %i-byte title limit', async (sourceTitle, maxTitleBytes, expected) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, {
      ...CONFIG,
      fallbackMaxBytes: Math.min(CONFIG.fallbackMaxBytes, maxTitleBytes),
      maxTitleBytes,
    })
    const parent = ctx.sessions.create(SessionId(`parent-${maxTitleBytes}-${sourceTitle}`))
    parent.append('session/title', {
      title: sourceTitle,
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const child = ctx.sessions.fork(
      parent,
      undefined,
      SessionId(`fork-${maxTitleBytes}-${sourceTitle}`),
    )

    const accepted = ctx.sessionTitle.increaseForkTitle(child)

    expect(accepted).toMatchObject({
      title: expected,
      messageSeqs: [],
      source: { kind: 'fork' },
    })
    expect(Buffer.byteLength(accepted?.title ?? '', 'utf8')).toBeLessThanOrEqual(maxTitleBytes)
    expect(foldSessionTitle(child.events)?.source).toEqual({ kind: 'fork' })
    expect(ctx.sessionTitle.increaseForkTitle(child)).toBeUndefined()
  })

  it('does nothing without a seed title and bounds provenance-only fallback under tiny current limits', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, {
      fallbackMaxWords: 1,
      fallbackMaxBytes: 2,
      maxTitleBytes: 2,
    })
    const untitledParent = ctx.sessions.create(SessionId('fork-untitled-parent'))
    const untitled = ctx.sessions.fork(
      untitledParent,
      undefined,
      SessionId('fork-untitled'),
    )
    expect(ctx.sessionTitle.increaseForkTitle(untitled)).toBeUndefined()
    expect(untitled.events.some(event => event.type === 'session/title')).toBe(false)

    const tooSmallParent = ctx.sessions.create(SessionId('fork-marker-too-small-parent'))
    tooSmallParent.append('session/title', {
      title: 'A',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const tooSmall = ctx.sessions.fork(
      tooSmallParent,
      undefined,
      SessionId('fork-marker-too-small'),
    )
    expect(ctx.sessionTitle.increaseForkTitle(tooSmall)).toMatchObject({
      title: 'A',
      messageSeqs: [],
      source: { kind: 'fork' },
    })
    expect(tooSmall.events.filter(event => event.type === 'session/title')).toHaveLength(2)
    expect(ctx.sessionTitle.increaseForkTitle(tooSmall)).toBeUndefined()

    // The seeded value may have been accepted under an older, larger config.
    // Provenance repair still obeys the CURRENT byte limit after a shrink.
    const shrunkParent = ctx.sessions.create(SessionId('fork-config-shrink-parent'))
    shrunkParent.append('session/title', {
      title: 'ABCD',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const shrunk = ctx.sessions.fork(
      shrunkParent,
      undefined,
      SessionId('fork-config-shrink'),
    )
    const shrunkAccepted = ctx.sessionTitle.increaseForkTitle(shrunk)
    expect(shrunkAccepted).toMatchObject({
      title: 'AB',
      messageSeqs: [],
      source: { kind: 'fork' },
    })
    expect(Buffer.byteLength(shrunkAccepted?.title ?? '', 'utf8')).toBeLessThanOrEqual(2)

    // With fewer bytes than one inherited code point, there is no valid
    // non-empty title event to append. The service reports a clean no-op.
    const emptyNormalizedParent = ctx.sessions.create(SessionId('fork-empty-normalized-parent'))
    emptyNormalizedParent.append('session/title', {
      title: '计划',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    const emptyNormalized = ctx.sessions.fork(
      emptyNormalizedParent,
      undefined,
      SessionId('fork-empty-normalized'),
    )
    expect(ctx.sessionTitle.increaseForkTitle(emptyNormalized)).toBeUndefined()
    expect(emptyNormalized.events.filter(event => event.type === 'session/title')).toHaveLength(1)
  })

  it('rejects a detached session', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionTitleService, CONFIG)
    expect(() => ctx.sessionTitle.increaseForkTitle(Session.create(SessionId('detached-fork'))))
      .toThrow(/not live in this store/)

    const ordinary = ctx.sessions.create(SessionId('ordinary-session'))
    ordinary.append('session/title', {
      title: 'Ordinary',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    expect(() => ctx.sessionTitle.increaseForkTitle(ordinary)).toThrow(/not a seeded fork child/)

    const forged = ctx.sessions.create(SessionId('forged-fork-meta'), {
      meta: { parentSession: ordinary.id, seedLength: 1 },
    })
    forged.append('session/title', {
      title: 'Forged',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    expect(forged.firstLiveSeq).toBe(0)
    expect(() => ctx.sessionTitle.increaseForkTitle(forged)).toThrow(/not a seeded fork child/)
  })
})
