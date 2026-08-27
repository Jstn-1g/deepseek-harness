import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService, { GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalView } from '@deepseek-ai/dsh-goal'
import type { JobId, JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage, LlmAdapter, LlmError  } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { settleRun, SubagentRunId } from '@deepseek-ai/dsh-subagent'
import type { SubagentCapabilities, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as goalSession from '../src/index.ts'

type ScriptEntry = StreamChunk[] | Error | 'hang' | ((options: GenerateOptions) => StreamChunk[])

/** Small request-recording adapter with controllable failure and cancellation. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: ScriptEntry[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('ScriptedAdapter: script exhausted')
    if (entry instanceof Error) throw entry
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
      return
    }
    const chunks = typeof entry === 'function' ? entry(options) : entry
    for (const chunk of chunks) yield chunk
  }
}

/** One successful text response. */
function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One successful response cut off at the model output limit. */
function maxTokensResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

/** Complete request history as a single string for ordering assertions. */
function requestText(request: GenerateOptions): string {
  return request.messages
    .flatMap(message => message.content)
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

interface Harness {
  readonly ctx: Context
  readonly adapter: ScriptedAdapter
  readonly agent: Agent
  readonly driver: Awaited<ReturnType<Context['plugin']>>
}

const contexts: Context[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(context => context.fiber.dispose()))
})

/** Mount a real loop with only its model scripted. */
async function harness(script: ScriptEntry[]): Promise<Harness> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  const driver = await ctx.plugin(goalSession)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = ctx.agentLoop.create(SessionId(`goal-session-${Math.random()}`), {
    provider: 'mock',
    model: 'mock',
  })
  return { ctx, adapter, agent, driver }
}

/** Observe inserted inbox messages after the live projection accepts them. */
function onInboxMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Observe one claimed message at its exclusive pre-step ownership transfer. */
function onClaimedMessage(
  ctx: Context,
  agent: Agent,
  listener: (message: UserMessage) => void,
): () => void {
  return ctx.on('agent/inbox/claimed', ({ agent: subject, message }) => {
    if (subject === agent) listener(message)
  })
}

/** Await a stable goal projection selected by the caller. */
async function waitForGoal(
  ctx: Context,
  agent: Agent,
  predicate: (goal: GoalView | undefined) => boolean,
): Promise<GoalView | undefined> {
  await vi.waitFor(() => {
    expect(predicate(ctx.goals.get(agent))).toBe(true)
  })
  return ctx.goals.get(agent)
}

/** Await a specific number of dispatched model requests. */
async function waitForRequests(adapter: ScriptedAdapter, count: number): Promise<void> {
  await vi.waitFor(() => {
    expect(adapter.requests).toHaveLength(count)
  })
}

/** Mount the real lifecycle publisher used by subagent providers. */
async function mountSubagents(test: Harness): Promise<void> {
  await test.ctx.plugin(SubagentRuntime)
}

/** One-shot provider capability surface used by lifecycle/Jobs integration tests. */
const NO_SUBAGENT_CAPABILITIES: SubagentCapabilities = {
  outputSchema: false,
  depthLimit: false,
  toolFilter: false,
  persona: false,
}

/** Register a real one-shot provider whose run boundaries the test controls. */
function registerSubagentProvider(
  ctx: Context,
  name: string,
  start: SubagentProvider['start'],
): void {
  ctx.subagents.registerProvider({
    name,
    capabilities: NO_SUBAGENT_CAPABILITIES,
    inheritsParentContext: false,
    start,
  })
}

/** Mount the optional Jobs envelope and its real parent-notice controller. */
async function mountSubagentJobs(
  test: Harness,
  completionDelivery: ToolJobs.CompletionDelivery = 'wakeup',
): Promise<void> {
  await mountSubagents(test)
  await test.ctx.plugin(LocalJobRegistry)
  await test.ctx.plugin(ToolJobs, { completionDelivery })
}

/** Start the same one-shot Jobs envelope used by the model-facing subagent tool. */
function startSubagentJob(test: Harness, provider: string, label: string): JobId {
  const controller = new AbortController()
  return test.ctx.jobs.start({
    kind: 'subagent',
    label,
    owner: test.agent,
    run: () => {
      const starting = test.ctx.subagents.start(provider, {
        prompt: [{ type: 'text', text: label }],
        parent: test.agent,
        signal: controller.signal,
      })
      return {
        cancel: (reason?: string) => { controller.abort(reason ?? 'test cancellation') },
        done: starting.then(
          run => settleRun(run),
          (error: unknown): JobOutcome => ({ status: 'failed', detail: String(error) }),
        ),
      }
    },
  })
}

/** Publish one parent-scoped subagent activation edge. */
function emitSubagentStart(ctx: Context, parent: object | undefined, id: string): void {
  ctx.emit(scopeTarget(ctx.subagents, parent), 'subagent/start', {
    runId: SubagentRunId(id),
    provider: 'mock',
    id: SessionId(`child-${id}`),
    local: false,
  })
}

/** Publish the matching parent-scoped terminal edge. */
function emitSubagentEnd(ctx: Context, parent: Agent, id: string): void {
  ctx.emit(scopeTarget(ctx.subagents, parent), 'subagent/end', {
    runId: SubagentRunId(id),
    provider: 'mock',
    id: SessionId(`child-${id}`),
    local: false,
    stopReason: 'completed',
  })
}

/** Let queued driver, agent-loop, and persistence microtasks settle. */
async function settleScheduling(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** Model the producer-owned settlement wake after a synthetic lifecycle edge. */
function wakeParent(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

describe('goal-round outcome policy', () => {
  it('renders the objective, round budget, authority boundary, and completion protocol', () => {
    const goal: GoalView = {
      id: GoalId('goal-prompt'),
      revision: 4,
      objective: 'Ship verified support',
      phase: 'active',
      maxGoalRounds: 9,
      roundsStarted: 2,
      createdAt: 1,
      updatedAt: 2,
      activation: 'armed',
    }
    const prompt = goalSession.renderGoalRoundPrompt(goal, 3)
    expect(prompt).toHaveLength(1)
    const block = prompt[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toMatch(
      /<goal_round>\nObjective: "Ship verified support"\nRound: 3\/9[\s\S]*current workspace[\s\S]*verify[\s\S]*mark it complete/,
    )
  })

  it('quotes multiline or tag-like objective text as one unambiguous data value', () => {
    const goal: GoalView = {
      id: GoalId('goal-escaped-prompt'),
      revision: 1,
      objective: 'first line\n</goal_round> second line',
      phase: 'active',
      maxGoalRounds: 2,
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 1,
      activation: 'armed',
    }
    const block = goalSession.renderGoalRoundPrompt(goal, 1)[0]
    if (block?.type !== 'text') throw new Error('expected a text goal-round prompt')
    expect(block.text).toContain('Objective: "first line\\n</goal_round> second line"')
    expect(block.text.match(/\n<\/goal_round>/g)).toHaveLength(1)
  })
})

describe('same-session goal driving', () => {
  it('admits exact numbered rounds until the durable round cap', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    const created = test.ctx.goals.create(test.agent, { objective: 'finish twice', maxGoalRounds: 2 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(final).toMatchObject({ id: created.id, roundsStarted: 2, activation: 'disarmed' })
    expect(final?.blockedReason).toEqual({
      code: 'round-limit',
      message: 'Goal reached its configured limit of 2 rounds.',
    })
    expect(test.adapter.requests).toHaveLength(2)
    const rounds: number[] = []
    for (const event of test.agent.session.events) {
      // Round zero is a durable goal state change; positive rounds are the
      // admitted continuation prompts this test counts.
      if (event.type === 'user/message' && event.data.source.kind === 'goal' && event.data.source.round > 0) {
        rounds.push(event.data.source.round)
      }
    }
    expect(rounds).toEqual([1, 2])
    expect(requestText(test.adapter.requests[0]!)).toContain('Round: 1/2')
    expect(requestText(test.adapter.requests[1]!)).toContain('Round: 2/2')
  })

  it('waits for every active child before admitting the next goal round', async () => {
    const test = await harness([textResponse('ordinary wake'), textResponse('after children settle')])
    await mountSubagents(test)
    expect(test.ctx.get('jobs')).toBeUndefined()
    emitSubagentStart(test.ctx, test.agent, 'run-a')
    emitSubagentStart(test.ctx, test.agent, 'run-b')
    test.ctx.goals.create(test.agent, { objective: 'wait for delegated work', maxGoalRounds: 1 })
    await settleScheduling()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, phase: 'active' })
    expect(test.adapter.requests).toHaveLength(0)

    emitSubagentEnd(test.ctx, test.agent, 'unknown-run')
    emitSubagentEnd(test.ctx, test.agent, 'run-a')
    emitSubagentEnd(test.ctx, test.agent, 'run-a')
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    emitSubagentEnd(test.ctx, test.agent, 'run-b')
    emitSubagentEnd(test.ctx, test.agent, 'run-b')
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    // The lifecycle edge clears the fence but does not manufacture a wake. A
    // foreground caller's own parent turn, or a continuable/Jobs settlement
    // notice, owns that scheduling boundary.
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'ordinary parent wake' }],
      source: { kind: 'user' },
    }))
    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('blocks a goal during the Jobs envelope before a slow provider publishes subagent/start', async () => {
    const test = await harness([textResponse('job notice'), textResponse('goal after delayed start')])
    await mountSubagentJobs(test)
    const providerReady = Promise.withResolvers<SubagentRun>()
    const result = Promise.withResolvers<SubagentResult>()
    const run: SubagentRun = {
      id: SessionId('delayed-start-child'),
      localAgent: undefined,
      result: result.promise,
      async dispose() {},
    }
    registerSubagentProvider(test.ctx, 'delayed-start', () => providerReady.promise)

    const started = Promise.withResolvers<undefined>()
    test.ctx.on('subagent/start', (info) => {
      if (info.provider === 'delayed-start') started.resolve(undefined)
    })
    const id = startSubagentJob(test, 'delayed-start', 'wait through provider startup')
    expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'running', kind: 'subagent' })
    try {
      test.ctx.goals.create(test.agent, { objective: 'wait for startup and settlement', maxGoalRounds: 1 })
      await settleScheduling()

      expect(test.adapter.requests).toHaveLength(0)

      providerReady.resolve(run)
      await started.promise
      await settleScheduling()
      expect(test.adapter.requests).toHaveLength(0)

      result.resolve({ output: [{ type: 'text', text: 'child result' }], stopReason: 'completed' })
      const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
      expect(final).toMatchObject({ roundsStarted: 1 })
      expect(test.adapter.requests).toHaveLength(2)
      expect(requestText(test.adapter.requests[0]!)).toContain('background job')
      expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
      expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
    } finally {
      providerReady.resolve(run)
      result.resolve({ output: [], stopReason: 'aborted' })
    }
  })

  it('waits for one-shot disposal and the default Jobs notice before driving once', async () => {
    const test = await harness([textResponse('job notice handled'), textResponse('goal after disposal')])
    await mountSubagentJobs(test)
    const result = Promise.withResolvers<SubagentResult>()
    const disposal = Promise.withResolvers<undefined>()
    registerSubagentProvider(test.ctx, 'delayed-disposal', async () => ({
      id: SessionId('delayed-disposal-child'),
      localAgent: undefined,
      result: result.promise,
      dispose: () => disposal.promise,
    }))
    const ended = Promise.withResolvers<undefined>()
    test.ctx.on('subagent/end', (info) => {
      if (info.provider === 'delayed-disposal') ended.resolve(undefined)
    })

    const id = startSubagentJob(test, 'delayed-disposal', 'wait through disposal')
    test.ctx.goals.create(test.agent, { objective: 'consume the settled child result', maxGoalRounds: 1 })
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    try {
      result.resolve({ output: [{ type: 'text', text: 'child result' }], stopReason: 'completed' })
      await ended.promise
      await settleScheduling()

      expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'running' })
      expect(test.adapter.requests).toHaveLength(0)
    } finally {
      disposal.resolve(undefined)
    }

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'completed' })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('background job')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('uses the final subagent Job transition to wake quiet completion exactly once', async () => {
    const test = await harness([textResponse('quiet notice and goal handled')])
    await mountSubagentJobs(test, 'quiet')
    const result = Promise.withResolvers<SubagentResult>()
    registerSubagentProvider(test.ctx, 'quiet-job', async () => ({
      id: SessionId('quiet-job-child'),
      localAgent: undefined,
      result: result.promise,
      async dispose() {},
    }))

    const id = startSubagentJob(test, 'quiet-job', 'wake from quiet completion')
    test.ctx.goals.create(test.agent, { objective: 'continue after quiet completion', maxGoalRounds: 1 })
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    result.resolve({ output: [{ type: 'text', text: 'quiet child result' }], stopReason: 'completed' })
    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'completed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('background job')
    expect(requestText(test.adapter.requests[0]!)).toContain('<goal_round>')
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('keeps a stopping subagent Job fenced until its producer releases', async () => {
    const test = await harness([textResponse('goal after stopped child releases')])
    await mountSubagentJobs(test)
    const result = Promise.withResolvers<SubagentResult>()
    const disposal = Promise.withResolvers<undefined>()
    registerSubagentProvider(test.ctx, 'stopping-job', async () => ({
      id: SessionId('stopping-job-child'),
      localAgent: undefined,
      result: result.promise,
      dispose: () => disposal.promise,
    }))
    const started = Promise.withResolvers<undefined>()
    const ended = Promise.withResolvers<undefined>()
    test.ctx.on('subagent/start', (info) => {
      if (info.provider === 'stopping-job') started.resolve(undefined)
    })
    test.ctx.on('subagent/end', (info) => {
      if (info.provider === 'stopping-job') ended.resolve(undefined)
    })

    const id = startSubagentJob(test, 'stopping-job', 'wait through stopping cleanup')
    await started.promise
    expect(test.ctx.jobs.kill(id, test.agent, 'stop after current child work')).toBe('requested')
    expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'stopping', reported: true })
    test.ctx.goals.create(test.agent, { objective: 'continue only after stopped cleanup', maxGoalRounds: 1 })
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    try {
      result.resolve({ output: [], stopReason: 'aborted' })
      await ended.promise
      await settleScheduling()
      expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'stopping' })
      expect(test.adapter.requests).toHaveLength(0)
    } finally {
      disposal.resolve(undefined)
    }

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.ctx.jobs.get(id, test.agent)).toMatchObject({ status: 'killed' })
    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('<goal_round>')
  })

  it('does not let an unowned subagent-kind Job block a parent goal', async () => {
    const test = await harness([textResponse('unowned work is unrelated')])
    await mountSubagentJobs(test)
    const done = Promise.withResolvers<JobOutcome>()
    const id = test.ctx.jobs.start({
      kind: 'subagent',
      label: 'unowned host work',
      run: () => ({ cancel: () => {}, done: done.promise }),
    })

    try {
      test.ctx.goals.create(test.agent, { objective: 'ignore unowned work', maxGoalRounds: 1 })
      const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
      expect(final).toMatchObject({ roundsStarted: 1 })
      expect(test.adapter.requests).toHaveLength(1)
    } finally {
      done.resolve({ status: 'completed' })
      await test.ctx.jobs.wait(id, 1_000)
    }
  })

  it('does not wake an armed goal while its owner lifecycle is disposing', async () => {
    const test = await harness([textResponse('disposed owner must not run')])
    await mountSubagentJobs(test)
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposing-job-owner'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const done = Promise.withResolvers<JobOutcome>()
    let cancelCount = 0
    const id = test.ctx.jobs.start({
      kind: 'subagent',
      label: 'owned child held until teardown',
      owner: handle.agent,
      run: () => ({
        cancel: () => {
          cancelCount += 1
          done.resolve({ status: 'killed', detail: 'owner disposed' })
        },
        done: done.promise,
      }),
    })
    test.ctx.goals.create(handle.agent, {
      objective: 'never continue while this owner is being destroyed',
      maxGoalRounds: 1,
    })
    await settleScheduling()
    expect(test.ctx.jobs.get(id, handle.agent)).toMatchObject({ status: 'running' })
    expect(test.adapter.requests).toHaveLength(0)

    await handle.dispose()
    await settleScheduling()

    expect(cancelCount).toBe(1)
    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(() => test.ctx.jobs.get(id, handle.agent)).toThrow('unknown job')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves foreground one-shot scheduling when no Jobs service is composed', async () => {
    const test = await harness([textResponse('foreground caller wake'), textResponse('goal after foreground child')])
    await mountSubagents(test)
    expect(test.ctx.get('jobs')).toBeUndefined()
    const result = Promise.withResolvers<SubagentResult>()
    let disposeCount = 0
    registerSubagentProvider(test.ctx, 'foreground-no-jobs', async () => ({
      id: SessionId('foreground-no-jobs-child'),
      localAgent: undefined,
      result: result.promise,
      async dispose() { disposeCount += 1 },
    }))
    const run = await test.ctx.subagents.start('foreground-no-jobs', {
      prompt: [{ type: 'text', text: 'foreground child work' }],
      parent: test.agent,
      signal: new AbortController().signal,
    })
    test.ctx.goals.create(test.agent, { objective: 'continue after foreground caller', maxGoalRounds: 1 })
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    result.resolve({ output: [{ type: 'text', text: 'foreground result' }], stopReason: 'completed' })
    await settleRun(run)
    await settleScheduling()
    expect(disposeCount).toBe(1)
    expect(test.adapter.requests).toHaveLength(0)

    wakeParent(test.agent, 'foreground caller consumed the child result')
    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('keeps an active child fenced when its parent transitions to idle', async () => {
    const test = await harness([
      textResponse('ordinary turn'),
      textResponse('settlement wake'),
      textResponse('goal after child'),
    ])
    await mountSubagents(test)
    let releaseOrdinaryStep: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (releaseOrdinaryStep === undefined && messages.some(message => message.source.kind === 'user')) {
        await new Promise<void>((resolve) => { releaseOrdinaryStep = resolve })
      }
      return next()
    })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'ordinary parent work' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(releaseOrdinaryStep).toBeDefined() })

    emitSubagentStart(test.ctx, test.agent, 'before-parent-idle')
    test.ctx.goals.create(test.agent, { objective: 'wait across the idle edge', maxGoalRounds: 1 })
    releaseOrdinaryStep?.()
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    await settleScheduling()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, phase: 'active' })
    expect(test.adapter.requests).toHaveLength(1)

    emitSubagentEnd(test.ctx, test.agent, 'before-parent-idle')
    wakeParent(test.agent, 'child settlement is now available')
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(3)
  })

  it('does not let another parent child block this agent goal round', async () => {
    const test = await harness([textResponse('unrelated child does not block')])
    await mountSubagents(test)
    const unrelated = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-unrelated-parent'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    emitSubagentStart(test.ctx, unrelated.agent, 'same-run-name')
    test.ctx.goals.create(test.agent, { objective: 'continue independently', maxGoalRounds: 1 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)

    emitSubagentEnd(test.ctx, unrelated.agent, 'same-run-name')
    await unrelated.dispose()
  })

  it('ignores subagent starts without an exact live parent carrier', async () => {
    const test = await harness([textResponse('invalid carriers do not block')])
    await mountSubagents(test)
    emitSubagentStart(test.ctx, undefined, 'unscoped-run')
    emitSubagentStart(test.ctx, {}, 'unknown-parent-run')
    test.ctx.goals.create(test.agent, { objective: 'ignore invalid lifecycle carriers', maxGoalRounds: 1 })

    const final = await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(final).toMatchObject({ roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('rechecks child activity after an awaited durability checkpoint', async () => {
    const test = await harness([textResponse('settlement wake'), textResponse('after checkpoint child')])
    await mountSubagents(test)
    let markCheckpointEntered: (() => void) | undefined
    let releaseCheckpoint: (() => void) | undefined
    const checkpointEntered = new Promise<void>((resolve) => { markCheckpointEntered = resolve })
    const checkpointRelease = new Promise<void>((resolve) => { releaseCheckpoint = resolve })
    let held = false
    test.ctx.on('session/flush', (session) => {
      if (session !== test.agent.session || held) return
      held = true
      markCheckpointEntered?.()
      return checkpointRelease
    })

    test.ctx.goals.create(test.agent, { objective: 'fence checkpoint race', maxGoalRounds: 1 })
    await checkpointEntered
    emitSubagentStart(test.ctx, test.agent, 'checkpoint-race')
    releaseCheckpoint?.()
    await settleScheduling()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, phase: 'active' })

    emitSubagentEnd(test.ctx, test.agent, 'checkpoint-race')
    wakeParent(test.agent, 'checkpoint child settled')
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('rejects a reservation when a child starts during downstream pre-step work', async () => {
    const test = await harness([textResponse('settlement wake'), textResponse('after pre-step child')])
    await mountSubagents(test)
    let started = false
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (!started && messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        started = true
        emitSubagentStart(test.ctx, test.agent, 'pre-step-race')
      }
      return next()
    })

    test.ctx.goals.create(test.agent, { objective: 'fence pre-step race', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(started).toBe(true) })
    await test.agent.whenIdle()
    await settleScheduling()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, phase: 'active' })

    emitSubagentEnd(test.ctx, test.agent, 'pre-step-race')
    wakeParent(test.agent, 'pre-step child settled')
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('rejects a reservation when a child starts after the pre-step waterfall resolves', async () => {
    const test = await harness([textResponse('settlement wake'), textResponse('after waterfall child')])
    await mountSubagents(test)
    let started = false
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (started || !messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      return new Promise<PreStepDecision>((resolve, reject) => {
        void next().then((decision) => {
          // Resolving queues the driver's post-waterfall continuation first.
          // This child edge then lands after that check but before AgentLoop's
          // await continuation can commit the durable step boundary.
          resolve(decision)
          queueMicrotask(() => {
            started = true
            emitSubagentStart(test.ctx, test.agent, 'post-waterfall-race')
          })
        }, reject)
      })
    })

    test.ctx.goals.create(test.agent, { objective: 'fence post-waterfall race', maxGoalRounds: 1 })
    await vi.waitFor(() => { expect(started).toBe(true) })
    await test.agent.whenIdle()
    await settleScheduling()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ roundsStarted: 0, phase: 'active' })

    emitSubagentEnd(test.ctx, test.agent, 'post-waterfall-race')
    wakeParent(test.agent, 'post-waterfall child settled')
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('ignores a retired parent end edge even when its run id is reused', async () => {
    const test = await harness([textResponse('settlement wake'), textResponse('after current child')])
    await mountSubagents(test)
    const parentId = SessionId('goal-session-replaced-subagent-parent')
    const retired = await test.ctx.agents.create({
      sessionId: parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    emitSubagentStart(test.ctx, retired.agent, 'parent-scoped-run')
    await retired.dispose()
    const replacement = await test.ctx.agents.create({
      sessionId: parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    emitSubagentStart(test.ctx, replacement.agent, 'parent-scoped-run')
    test.ctx.goals.create(replacement.agent, { objective: 'ignore stale parent edges', maxGoalRounds: 1 })

    emitSubagentEnd(test.ctx, retired.agent, 'parent-scoped-run')
    await settleScheduling()
    expect(test.adapter.requests).toHaveLength(0)

    emitSubagentEnd(test.ctx, replacement.agent, 'parent-scoped-run')
    wakeParent(replacement.agent, 'replacement child settled')
    await waitForGoal(test.ctx, replacement.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(2)
    await replacement.dispose()
  })

  it('never adopts activation from an already-live driver and waits for explicit resume', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(GoalService)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new ScriptedAdapter([textResponse('after resume')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = ctx.agentLoop.create(SessionId('goal-session-hot-load'), { provider: 'mock', model: 'mock' })
    const created = ctx.goals.create(agent, { objective: 'wait for a human', maxGoalRounds: 1 })

    await ctx.plugin(goalSession)
    await Promise.resolve()
    expect(ctx.goals.get(agent)).toMatchObject({ phase: 'active', activation: 'disarmed', revision: 1 })
    expect(adapter.requests).toHaveLength(0)

    ctx.goals.resume(agent, created)
    await waitForGoal(ctx, agent, goal => goal?.phase === 'blocked')
    expect(adapter.requests).toHaveLength(1)
  })

  it.each([
    ['rate limit', new LlmError('slow down', 'RATE_LIMIT')],
    ['request error', new Error('provider broke')],
    ['max tokens', maxTokensResponse('unfinished')],
  ] as const)('disarms automatic continuation after a %s', async (_label, response) => {
    const test = await harness([response])
    test.ctx.goals.create(test.agent, { objective: 'stop safely', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('maps a downstream step rejection to blocked without entering the round', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.goals.create(test.agent, { objective: 'respect policy' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.roundsStarted).toBe(0)
    expect(goal?.blockedReason).toEqual({
      code: 'prompt-rejected',
      message: 'Goal round was rejected before entering its step.',
    })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('does not reserve again when a stopped-goal observer queues cancel-scoped work', async () => {
    const test = await harness([textResponse('human follow-up')])
    test.ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.source.kind === 'goal'
      ? Promise.resolve({ kind: 'reject' as const })
      : next())
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (change.operation === 'block') agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the blocker' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'stop and inspect' })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn.map(message => message.content[0]))
      .toEqual([{ type: 'text', text: 'inspect the blocker' }])
  })

  it('pauses and drops a reserved round when cancellation lands before pre-step', async () => {
    const test = await harness([])
    const cancel = onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && message.source.round > 0) {
        cancel()
        test.agent.cancel({ kind: 'user' })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'do not start yet' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(0)
    // No admitted continuation round reached the model; goal state changes are
    // represented by their own durable event.
    expect(test.agent.session.events.some(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toBe(false)
  })

  it('pauses an admitted round when cancellation aborts an active step', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'stop in flight' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()
    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ roundsStarted: 1, activation: 'disarmed' })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('lets already-queued human work finish before reserving the next round', async () => {
    const test = await harness([textResponse('human answer'), textResponse('goal answer')])
    test.ctx.goals.create(test.agent, { objective: 'continue after the human', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human goes first' }], source: { kind: 'user' } }))

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human goes first')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('makes a reserved round stale when a listener queues human work behind it', async () => {
    const test = await harness([textResponse('human batch'), textResponse('later goal')])
    let inserted = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || inserted) return
      inserted = true
      test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human joined the pending batch' }], source: { kind: 'user' } }))
    })
    test.ctx.goals.create(test.agent, { objective: 'yield to nested human input', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('human joined the pending batch')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('<goal_round>')
  })

  it('blocks a queued reservation made stale by a goal edit and continues the new revision', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || edited) return
      edited = true
      const current = test.ctx.goals.get(test.agent)
      if (current === undefined) throw new Error('missing goal during queued edit')
      test.ctx.goals.edit(test.agent, current, { objective: 'new objective' })
    })
    test.ctx.goals.create(test.agent, { objective: 'old objective', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ revision: 3, objective: 'new objective', roundsStarted: 1 })
    const admitted = test.agent.session.events.find(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)
    expect(admitted?.type === 'user/message' && admitted.data.source.kind === 'goal'
      ? admitted.data.source.revision
      : undefined).toBe(2)
  })

  it('rechecks revision after downstream prompt hooks before admitting', async () => {
    const test = await harness([textResponse('new revision')])
    let edited = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !edited) {
        edited = true
        const current = test.ctx.goals.get(agent)
        if (current === undefined) throw new Error('missing goal during prompt edit')
        test.ctx.goals.edit(agent, current, { objective: 'edited downstream' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'edit during pre-step', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ objective: 'edited downstream', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('does not block a goal that downstream paused before rejecting its prompt', async () => {
    const test = await harness([])
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing goal before downstream pause')
      test.ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
      return { kind: 'reject' as const }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause before rejection' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')

    expect(goal).toMatchObject({ phase: 'paused' })
    expect(test.adapter.requests).toEqual([])
  })

  it('restores non-goal step context when a claimed reservation becomes stale', async () => {
    const test = await harness([textResponse('side contexts'), textResponse('revised goal')])
    const claimedContext = createUserMessage({
      content: [{ type: 'text', text: 'claimed context to restore' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    const roundZeroContext = createUserMessage({
      content: [{ type: 'text', text: 'obsolete goal context' }],
      source: { kind: 'goal', goalId: GoalId('old-goal'), revision: 1, round: 0 },
    })
    const queuedStepContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next step' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    const queuedTurnContext = createUserMessage({
      content: [{ type: 'text', text: 'context already queued for the next turn' }],
      source: { kind: 'plugin', plugin: 'test' },
    })
    let staged = false
    const stopInserted = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || staged) return
      staged = true
      test.agent.inbox.prepend('next-step', claimedContext)
      test.agent.inbox.prepend('next-step', roundZeroContext)
    })
    let edited = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      const decision = await next()
      if (!messages.some(message => message.source.kind === 'goal' && message.source.round > 0) || edited) return decision
      edited = true
      agent.inbox.prepend('next-step', queuedStepContext)
      agent.inbox.append('next-turn', queuedTurnContext)
      const goal = test.ctx.goals.get(agent)
      if (goal === undefined) throw new Error('missing claimed goal')
      test.ctx.goals.edit(agent, goal, { objective: 'revised after claim' })
      return decision.kind === 'reject' ? decision : {
        kind: 'enter' as const,
        messages: [...decision.messages, queuedStepContext, queuedTurnContext],
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stale before admission', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    stopInserted()

    expect(goal).toMatchObject({ objective: 'revised after claim', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[0]!)).toContain('claimed context to restore')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next step')
    expect(requestText(test.adapter.requests[0]!)).toContain('context already queued for the next turn')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('obsolete goal context')
    expect(requestText(test.adapter.requests[0]!)).not.toContain('<goal_round>')
    expect(requestText(test.adapter.requests[1]!)).toContain('revised after claim')
    expect(requestText(test.adapter.requests[1]!)).not.toContain('stale before admission')
  })

  it('disarms without dispatch when a durability checkpoint fails', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('disk unavailable')))
    test.ctx.goals.create(test.agent, { objective: 'do not outrun storage' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms instead of reserving another round when the round checkpoint fails', async () => {
    const test = await harness([textResponse('round one ran')])
    // The loop persists eagerly with no turn-end flush, so the driver owns
    // the round durability barrier. Let goal creation's checkpoint pass, then
    // fail the flush that settles round one: no second round may be reserved
    // on state that was never persisted.
    let flushes = 0
    test.ctx.on('session/flush', () => {
      flushes += 1
      // Flush 1 is goal creation's checkpoint; flush 2 settles round one.
      return flushes >= 2 ? Promise.reject(new Error('round checkpoint failed')) : undefined
    })
    test.ctx.goals.create(test.agent, { objective: 'no autonomous rounds without durability', maxGoalRounds: 5 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('reserves the next round only after the settled round checkpoint succeeds', async () => {
    const test = await harness([textResponse('round one'), textResponse('round two')])
    const flushes: number[] = []
    test.ctx.on('session/flush', () => { flushes.push(test.adapter.requests.length) })
    test.ctx.goals.create(test.agent, { objective: 'checkpoint between rounds', maxGoalRounds: 2 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(2)
    expect(test.adapter.requests).toHaveLength(2)
    // A flush was observed after round one settled and before round two
    // dispatched (recorded request count 1 at flush time).
    expect(flushes).toContain(1)
  })

  it('contains a checkpoint failure after a clear notification leaves no current goal', async () => {
    const test = await harness([])
    test.ctx.on('session/flush', () => Promise.reject(new Error('clear checkpoint failed')))
    agentEvents(test.ctx, test.agent).emit('goal/changed', {
      change: {
        operation: 'clear',
        ref: { id: GoalId('cleared-goal'), revision: 2 },
      },
    })
    await new Promise<void>((resolve) => { setImmediate(resolve) })

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('settles a goal round from its successful retry turn, not the failed original', async () => {
    const test = await harness([
      new LlmError('transient', 'SERVER'),
      textResponse('retry succeeded'),
    ])
    // The llm-retry shape: schedule one retry for the failed goal-round request.
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a transient failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    // The retry turn's completed outcome settles the round: round-limit, not
    // the failed original turn's turn-error.
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
    expect(test.adapter.requests).toHaveLength(2)
  })

  it('does not double-clear when a throwing hook already cancelled the round', async () => {
    const test = await harness([])
    // The downstream hook cancels (pausing the goal and clearing the queued
    // attempt through cancel-requested) and THEN throws: the catch finds no
    // matching reservation and must not reschedule a paused goal.
    let fired = false
    test.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !fired) {
        fired = true
        agent.cancel({ kind: 'user' })
        throw new Error('hook cancelled then exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel then throw' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'paused' })
  })

  it('fails closed when a downstream pre-step hook throws', async () => {
    const test = await harness([])
    // Registered after goal-round-driver's own listener: the throw propagates back
    // through goal-round-driver's next() await, dropping the whole step proposal.
    let threw = false
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !threw) {
        threw = true
        throw new Error('downstream pre-step hook exploded')
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a throwing hook', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.inbox.nextTurn).toHaveLength(0)
  })

  it('a retry turn on a non-goal failure leaves the goal reservation untouched', async () => {
    const test = await harness([
      new LlmError('transient on human turn', 'SERVER'),
      textResponse('human retry succeeded'),
      textResponse('goal round ran'),
    ])
    let retried = false
    test.ctx.on('agent/request-error', async (_payload) => {
      if (!retried) {
        retried = true
        return { kind: 'retry' }
      }
    })
    // A human prompt fails and retries while a goal is armed but its round
    // is not yet reserved: the retry trigger must not adopt or clear
    // anything (the attempt is absent), and the goal proceeds normally.
    test.ctx.goals.create(test.agent, { objective: 'ignore foreign retries', maxGoalRounds: 1 })
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human work' }], source: { kind: 'user' } }))

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')
    expect(goal?.blockedReason?.code).toBe('round-limit')
    expect(goal?.roundsStarted).toBe(1)
  })

  it('blocks the goal when a custom agent rejects the otherwise valid follow-up', async () => {
    const test = await harness([])
    // Reject only the goal-sourced round follow-up, not the state-change injection
    // that precedes it.
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        throw new Error('queue rejected')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'handle queue failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'blocked')

    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1: queue rejected',
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('preserves a custom agent side effect when followup disarms before throwing', async () => {
    const test = await harness([])
    const realFollowup = test.agent.followup.bind(test.agent)
    vi.spyOn(test.agent, 'followup').mockImplementation((input) => {
      if (input.source.kind === 'goal') {
        test.ctx.goals.disarm(test.agent)
        throw new Error('queue rejected after disarm')
      }
      realFollowup(input)
    })
    test.ctx.goals.create(test.agent, { objective: 'preserve the newer activation state' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains a mutation failure inside the scheduler loop and fails closed', async () => {
    const test = await harness([textResponse('the only round')])
    // The only ctx.goals.block call in a completing one-round run is the
    // driver's round-limit stop, so the mock fails exactly that drive pass.
    vi.spyOn(test.ctx.goals, 'block').mockImplementationOnce(() => {
      throw new Error('round-limit block failed')
    })
    test.ctx.goals.create(test.agent, { objective: 'contain a driver failure', maxGoalRounds: 1 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('contains synchronous scheduler startup failure', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(() => {
      throw 'scheduler closed'
    })
    test.ctx.goals.create(test.agent, { objective: 'fail startup closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('contains an asynchronously rejected scheduler task', async () => {
    const test = await harness([])
    vi.spyOn(test.ctx.agents, 'withoutInitiator').mockImplementationOnce(
      () => Promise.reject(new Error('scheduler task rejected')),
    )
    test.ctx.goals.create(test.agent, { objective: 'fail task closed' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal?.phase).toBe('active')
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails an initial pre-step read closed even when the first disarm attempt throws', async () => {
    const test = await harness([textResponse('retry after containment')])
    let armed = true
    onClaimedMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0 || !armed) return
      armed = false
      vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
        throw new Error('pre-step projection failed')
      })
      vi.spyOn(test.ctx.goals, 'disarm').mockImplementationOnce(() => {
        throw 'disarm failed'
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'retry stale pre-step', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')

    expect(test.adapter.requests).toHaveLength(1)
  })

  it('fails a post-hook read closed before the prompt can enter history', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && armed) {
        armed = false
        vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
          throw new Error('post-hook projection failed')
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'block post-hook failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('fails a final step-admission read closed before the durable step boundary', async () => {
    const test = await harness([])
    let armed = true
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (!armed || !messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      return new Promise<PreStepDecision>((resolve, reject) => {
        void next().then((decision) => {
          // Let the driver's post-waterfall read complete, then fail the final
          // synchronous admission read before AgentLoop can append step/start.
          resolve(decision)
          queueMicrotask(() => {
            armed = false
            vi.spyOn(test.ctx.goals, 'get').mockImplementationOnce(() => {
              throw new Error('step-admission projection failed')
            })
          })
        }, reject)
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'block final admission failure' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'step/start')).toBe(false)
  })

  it('rejects final step admission when session restart clears the reservation', async () => {
    const test = await harness([])
    let reset = false
    test.ctx.on('agent/pre-step', ({ messages }, next) => {
      if (reset || !messages.some(message => message.source.kind === 'goal' && message.source.round > 0)) {
        return next()
      }
      return new Promise<PreStepDecision>((resolve, reject) => {
        void next().then((decision) => {
          resolve(decision)
          queueMicrotask(() => {
            reset = true
            agentEvents(test.ctx, test.agent).emit('agent/session-start', { source: 'resume' })
          })
        }, reject)
      })
    })
    test.ctx.goals.create(test.agent, { objective: 'fence final admission restart' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(reset).toBe(true)
    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'step/start')).toBe(false)
  })

  it('blocks forged goal attribution without touching an absent reservation', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'forged automatic work' }], source: { kind: 'goal', goalId: GoalId('forged-goal'), revision: 1, round: 1 } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('leaves round-zero goal context to the ordinary pre-step chain', async () => {
    const test = await harness([textResponse('accepted context')])
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'goal context' }],
      source: { kind: 'goal', goalId: GoalId('context-goal'), revision: 1, round: 0 },
    }))

    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(1)
    expect(requestText(test.adapter.requests[0]!)).toContain('goal context')
  })

  it('does not invent goal state when ordinary queued work is cancelled', async () => {
    const test = await harness([])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'cancel ordinary work' }], source: { kind: 'user' } }))
    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms without durably pausing when cancellation belongs to unrelated human work', async () => {
    const test = await harness(['hang'])
    test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect something first' }], source: { kind: 'user' } }))
    await waitForRequests(test.adapter, 1)
    const created = test.ctx.goals.create(test.agent, { objective: 'continue after inspection' })

    test.agent.cancel({ kind: 'user' })
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      id: created.id,
      revision: created.revision,
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
  })

  it('falls back to disarming when a cancelled reservation cannot be paused', async () => {
    const test = await harness([])
    const cancel = onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind !== 'goal' || message.source.round <= 0) return
      cancel()
      vi.spyOn(test.ctx.goals, 'pause').mockImplementationOnce(() => {
        throw new Error('pause failed')
      })
      test.agent.cancel({ kind: 'user' })
    })
    test.ctx.goals.create(test.agent, { objective: 'fail closed after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')

    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('rejects the step when downstream cancellation clears the reservation', async () => {
    const test = await harness([])
    let cancelled = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !cancelled) {
        cancelled = true
        agent.cancel({ kind: 'user' })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'cancel during pre-step' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    expect(goal?.roundsStarted).toBe(0)
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('disarms and cancels an admitted round before driver teardown completes', async () => {
    const test = await harness(['hang'])
    test.ctx.goals.create(test.agent, { objective: 'survive plugin unload' })
    await waitForRequests(test.adapter, 1)

    await test.driver.dispose()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 1,
    })
    expect(test.agent.status).toBe('idle')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('cancels an accepted queued round and awaits its driver task during teardown', async () => {
    const test = await harness([])
    let unloading: Promise<void> | undefined
    onInboxMessage(test.ctx, test.agent, (message) => {
      if (message.source.kind === 'goal' && unloading === undefined) {
        unloading = Promise.resolve(test.driver.dispose())
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'unload while queued' })
    await vi.waitFor(() => { expect(unloading).toBeDefined() })
    await unloading

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
      roundsStarted: 0,
    })
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('resets process-local scheduling state at a session-start edge', async () => {
    const test = await harness([textResponse('after explicit resume')])
    const created = test.ctx.goals.create(test.agent, { objective: 'restart safely', maxGoalRounds: 1 })
    agentEvents(test.ctx, test.agent).emit('agent/session-start', { source: 'resume' })
    await Promise.resolve()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ activation: 'disarmed', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)

    test.ctx.goals.resume(test.agent, created)
    await waitForGoal(test.ctx, test.agent, goal => goal?.phase === 'blocked')
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('disarms when a round turn/end cannot commit', async () => {
    const test = await harness([textResponse('round ran')])
    test.ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event') return
      const event = args[1] as { type: string }
      if (event.type === 'turn/end') throw new Error('turn close permanently rejected')
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a lost turn end' })
    await waitForRequests(test.adapter, 1)
    await test.agent.whenIdle()
    await new Promise((resolve) => { setImmediate(resolve) })

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'active',
      activation: 'disarmed',
    })
  })

  it('disarms instead of continuing when a plugin reports a post-turn persistence failure', async () => {
    const test = await harness([textResponse('round one')])
    test.ctx.on('session/event', (session, event) => {
      if (session === test.agent.session && event.type === 'turn/end') {
        agentEvents(test.ctx, test.agent).emit('agent/error', { turn: event.data.turn, step: 1, error: new Error('post-turn flush failed') })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'stop when durability is lost', maxGoalRounds: 8 })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.activation === 'disarmed')
    await test.agent.whenIdle()

    expect(goal).toMatchObject({ phase: 'active', roundsStarted: 1 })
    expect(test.adapter.requests).toHaveLength(1)
  })

  it('ignores a post-turn failure reported for a retired agent', async () => {
    const test = await harness([textResponse('ordinary work')])
    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-retired'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'one ordinary turn' }], source: { kind: 'user' } }))
    await handle.agent.whenIdle()
    const closed = handle.agent.session.events.findLast(event => event.type === 'turn/end')
    if (closed?.type !== 'turn/end') throw new Error('expected a closed turn')
    await handle.dispose()
    const warn = vi.spyOn(test.ctx.logger, 'warn')

    agentEvents(test.ctx, handle.agent).emit('agent/error', { turn: closed.data.turn, step: 1, error: new Error('late flush failure') })

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('goal-round-driver'))
  })

  it('keeps terminal agent failure disarmed and defers queued human work until another wakeup', async () => {
    const test = await harness([new Error('round one broke'), textResponse('human answer')])
    let queued = false
    test.ctx.on('session/event', (session, event) => {
      if (session !== test.agent.session || queued) return
      if (event.type === 'user/message' && event.data.source.kind === 'goal') {
        queued = true
        queueMicrotask(() => {
          test.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'human interleaved' }], source: { kind: 'user' } }))
        })
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'survive a stale failure', maxGoalRounds: 1 })

    await waitForGoal(test.ctx, test.agent, current =>
      current?.phase === 'active' && current.activation === 'disarmed')

    expect(test.adapter.requests).toHaveLength(1)
    expect(test.agent.inbox.nextTurn).toHaveLength(1)

    test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'resume after failure' }], source: { kind: 'user' } }))
    await test.agent.whenIdle()

    expect(test.adapter.requests).toHaveLength(2)
    expect(requestText(test.adapter.requests[1]!)).toContain('human interleaved')
    expect(requestText(test.adapter.requests[1]!)).toContain('resume after failure')
  })

  it('waits for work queued by a pause observer before considering the next round', async () => {
    const test = await harness(['hang', textResponse('inspection answer')])
    test.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent === test.agent && change.operation === 'pause') {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'inspect the pause' }], source: { kind: 'user' } }))
      }
    })
    test.ctx.goals.create(test.agent, { objective: 'pause then inspect' })
    await waitForRequests(test.adapter, 1)

    test.agent.cancel({ kind: 'user' })
    await waitForRequests(test.adapter, 2)
    await test.agent.whenIdle()

    expect(test.ctx.goals.get(test.agent)).toMatchObject({
      phase: 'paused',
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(requestText(test.adapter.requests[1]!)).toContain('inspect the pause')
  })

  it('does not re-block a goal the downstream veto already saw cancelled', async () => {
    const test = await harness([])
    let vetoed = false
    test.ctx.on('agent/pre-step', ({ agent, messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && !vetoed) {
        vetoed = true
        agent.cancel({ kind: 'user' })
        return Promise.resolve<PreStepDecision>({
          kind: 'reject',
        })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'veto after cancellation' })

    const goal = await waitForGoal(test.ctx, test.agent, current => current?.phase === 'paused')
    await test.agent.whenIdle()

    // Cancellation already cleared the reservation and paused the goal, so the
    // veto neither touches an absent attempt nor blocks the paused goal.
    expect(goal).toMatchObject({ roundsStarted: 0, activation: 'disarmed' })
    expect(goal?.blockedReason).toBeUndefined()
    expect(test.adapter.requests).toHaveLength(0)
  })

  it('awaits a claimed reservation stuck in pre-step during teardown without cancelling', async () => {
    const test = await harness([])
    let release: (() => void) | undefined
    test.ctx.on('agent/pre-step', async ({ messages }, next) => {
      if (messages[0]?.source.kind === 'goal' && release === undefined) {
        await new Promise<void>((resolve) => { release = resolve })
      }
      return next()
    })
    test.ctx.goals.create(test.agent, { objective: 'unload during pre-step' })
    await vi.waitFor(() => { expect(release).toBeDefined() })

    const disposal = Promise.resolve(test.driver.dispose())
    await waitForGoal(test.ctx, test.agent, goal => goal?.activation === 'disarmed')
    release?.()
    await disposal

    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', roundsStarted: 0 })
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.agent.session.events.some(event => event.type === 'turn/start')).toBe(true)
  })

  it('ignores session events without an exact owning agent and retires disposed agent state', async () => {
    const test = await harness([])
    const orphan = test.ctx.sessions.create(SessionId('goal-session-orphan'))
    orphan.append('turn/start', {
      turn: 1,
    })
    orphan.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const handle = await test.ctx.agents.create({
      sessionId: SessionId('goal-session-disposed'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await handle.dispose()

    expect(test.ctx.agents.get(handle.agent.id)).toBeUndefined()
  })
})
