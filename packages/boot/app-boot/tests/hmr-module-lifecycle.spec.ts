import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Hmr from '@deepseek-ai/cordis-plugin-hmr'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { expect, it } from 'vitest'

interface LifecycleState {
  activationFinished: boolean
  disposeFinished: number[]
  disposeStarted: number[]
  mounts: number[]
  overlaps: string[][]
  owners: Set<string>
  releaseOldDispose: PromiseWithResolvers<undefined>
  releaseSecondActivation: PromiseWithResolvers<undefined>
  secondMounted: PromiseWithResolvers<undefined>
  serviceAtMount: Array<number | undefined>
  oldDisposeStarted: PromiseWithResolvers<undefined>
}

interface RollbackState {
  disposeFinished: number[]
  mounts: number[]
  overlaps: string[][]
  owners: Set<string>
  releaseReplacementDispose: PromiseWithResolvers<undefined>
  replacementAttempted: PromiseWithResolvers<undefined>
  replacementDisposeStarted: PromiseWithResolvers<undefined>
  restored: PromiseWithResolvers<undefined>
}

interface CoalescedState {
  disposeFinished: number[]
  disposeStarted: number[]
  mounts: number[]
  overlaps: string[][]
  oldDisposeStarted: PromiseWithResolvers<undefined>
  owners: Set<string>
  releaseOldDispose: PromiseWithResolvers<undefined>
  thirdMounted: PromiseWithResolvers<undefined>
}

const STATE_SYMBOL = 'dsh.tests.hmr-module-lifecycle'
const STATE_KEY = Symbol.for(STATE_SYMBOL)

function pluginSource(generation: number): string {
  return [
    `const state = globalThis[Symbol.for(${JSON.stringify(STATE_SYMBOL)})]`,
    "export const name = 'hmr-module-lifecycle-fixture'",
    'export async function apply(ctx) {',
    `  const generation = ${generation}`,
    "  const staleService = ctx.get('hmrLifecycleFixture', false)",
    '  state.serviceAtMount.push(staleService?.generation)',
    '  if (state.owners.size > 0) state.overlaps.push([...state.owners])',
    '  state.owners.add(`generation-${generation}`)',
    '  state.mounts.push(generation)',
    "  ctx.provide('hmrLifecycleFixture', { generation })",
    '  if (generation === 2) {',
    '    state.secondMounted.resolve()',
    '    await state.releaseSecondActivation.promise',
    '    state.activationFinished = true',
    '  }',
    '  ctx.effect(() => async () => {',
    '    state.disposeStarted.push(generation)',
    '    if (generation === 1) {',
    '      state.oldDisposeStarted.resolve()',
    '      await state.releaseOldDispose.promise',
    '    }',
    '    state.owners.delete(`generation-${generation}`)',
    '    state.disposeFinished.push(generation)',
    '  })',
    '}',
    `// generation ${generation} ${'.'.repeat(generation)}`,
    '',
  ].join('\n')
}

const ROLLBACK_STATE_SYMBOL = 'dsh.tests.hmr-module-rollback'
const ROLLBACK_STATE_KEY = Symbol.for(ROLLBACK_STATE_SYMBOL)

function rollbackPluginSource(generation: number): string {
  return [
    `const state = globalThis[Symbol.for(${JSON.stringify(ROLLBACK_STATE_SYMBOL)})]`,
    "export const name = 'hmr-module-rollback-fixture'",
    'export function apply(ctx) {',
    `  const generation = ${generation}`,
    '  state.mounts.push(generation)',
    '  if (state.owners.size > 0) state.overlaps.push([...state.owners])',
    '  state.owners.add(`generation-${generation}`)',
    "  ctx.provide('hmrRollbackFixture', { generation })",
    '  ctx.effect(() => async () => {',
    '    if (generation === 2) {',
    '      state.replacementDisposeStarted.resolve()',
    '      await state.releaseReplacementDispose.promise',
    '    }',
    '    state.owners.delete(`generation-${generation}`)',
    '    state.disposeFinished.push(generation)',
    '  })',
    '  if (generation === 2) {',
    '    state.replacementAttempted.resolve()',
    "    throw new Error('replacement activation failed')",
    '  }',
    '  if (state.mounts.filter(value => value === 1).length === 2) state.restored.resolve()',
    '}',
    `// generation ${generation} ${'.'.repeat(generation)}`,
    '',
  ].join('\n')
}

const COALESCED_STATE_SYMBOL = 'dsh.tests.hmr-module-coalesced'
const COALESCED_STATE_KEY = Symbol.for(COALESCED_STATE_SYMBOL)

function coalescedPluginSource(generation: number): string {
  return [
    `const state = globalThis[Symbol.for(${JSON.stringify(COALESCED_STATE_SYMBOL)})]`,
    "export const name = 'hmr-module-coalesced-fixture'",
    'export function apply(ctx) {',
    `  const generation = ${generation}`,
    '  if (state.owners.size > 0) state.overlaps.push([...state.owners])',
    '  state.owners.add(`generation-${generation}`)',
    '  state.mounts.push(generation)',
    "  ctx.provide('hmrCoalescedFixture', { generation })",
    '  if (generation === 3) state.thirdMounted.resolve()',
    '  ctx.effect(() => async () => {',
    '    state.disposeStarted.push(generation)',
    '    if (generation === 1) {',
    '      state.oldDisposeStarted.resolve()',
    '      await state.releaseOldDispose.promise',
    '    }',
    '    state.owners.delete(`generation-${generation}`)',
    '    state.disposeFinished.push(generation)',
    '  })',
    '}',
    `// generation ${generation} ${'.'.repeat(generation)}`,
    '',
  ].join('\n')
}

async function bootHmr(dir: string): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(dir).href + '/'
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, {
    root: ['.'],
    ignored: [],
    debounce: 0,
    usePolling: true,
    interval: 10,
  })
  return ctx
}

function observedWithin(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<false>((resolve) => {
      setTimeout(() => { resolve(false) }, milliseconds)
    }),
  ])
}

it('waits for old module fibers to reach quiescence before mounting their replacements', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hmr-module-lifecycle-'))
  const filename = join(dir, 'plugin.mjs')
  const state: LifecycleState = {
    activationFinished: false,
    disposeFinished: [],
    disposeStarted: [],
    mounts: [],
    overlaps: [],
    owners: new Set(),
    releaseOldDispose: Promise.withResolvers<undefined>(),
    releaseSecondActivation: Promise.withResolvers<undefined>(),
    secondMounted: Promise.withResolvers<undefined>(),
    serviceAtMount: [],
    oldDisposeStarted: Promise.withResolvers<undefined>(),
  }
  ;(globalThis as unknown as Record<symbol, LifecycleState>)[STATE_KEY] = state
  writeFileSync(filename, pluginSource(1))
  const ctx = await bootHmr(dir)
  try {
    const id = await ctx.loader.create({ name: './plugin.mjs' })
    await ctx.loader.await()
    const entry = ctx.loader.resolve(id)
    expect(entry?.fiber).toBeDefined()
    expect(ctx.get('hmrLifecycleFixture')).toEqual({ generation: 1 })
    expect(state.mounts).toEqual([1])

    const reload = Promise.withResolvers<undefined>()
    let reloads = 0
    ctx.on('hmr/reload', () => {
      reloads += 1
      reload.resolve(undefined)
    })
    writeFileSync(filename, pluginSource(2))
    await state.oldDisposeStarted.promise

    // The old fiber owns an asynchronous registry cleanup. HMR must not
    // mount generation 2 while that identity is still present.
    await expect(observedWithin(state.secondMounted.promise, 200)).resolves.toBe(false)
    expect(state.disposeFinished).toEqual([])
    expect(state.owners).toEqual(new Set(['generation-1']))

    state.releaseOldDispose.resolve(undefined)
    await state.secondMounted.promise
    expect(state.activationFinished).toBe(false)
    expect(reloads).toBe(0)

    state.releaseSecondActivation.resolve(undefined)
    await reload.promise
    await entry.fiber!.await()

    expect(state.activationFinished).toBe(true)
    expect(reloads).toBe(1)
    expect(state.mounts).toEqual([1, 2])
    expect(state.disposeStarted).toEqual([1])
    expect(state.disposeFinished).toEqual([1])
    expect(state.overlaps).toEqual([])
    expect(state.serviceAtMount).toEqual([undefined, undefined])
    expect(state.owners).toEqual(new Set(['generation-2']))
    expect(ctx.get('hmrLifecycleFixture')).toEqual({ generation: 2 })
  } finally {
    state.releaseOldDispose.resolve(undefined)
    state.releaseSecondActivation.resolve(undefined)
    await ctx.fiber.dispose()
    Reflect.deleteProperty(globalThis, STATE_KEY)
    rmSync(dir, { recursive: true, force: true })
  }
})

it('publishes reload only after activation and restores the previous generation on failure', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hmr-module-rollback-'))
  const filename = join(dir, 'plugin.mjs')
  const state: RollbackState = {
    disposeFinished: [],
    mounts: [],
    overlaps: [],
    owners: new Set(),
    releaseReplacementDispose: Promise.withResolvers<undefined>(),
    replacementAttempted: Promise.withResolvers<undefined>(),
    replacementDisposeStarted: Promise.withResolvers<undefined>(),
    restored: Promise.withResolvers<undefined>(),
  }
  ;(globalThis as unknown as Record<symbol, RollbackState>)[ROLLBACK_STATE_KEY] = state
  writeFileSync(filename, rollbackPluginSource(1))
  const ctx = await bootHmr(dir)
  try {
    const id = await ctx.loader.create({ name: './plugin.mjs' })
    await ctx.loader.await()
    const entry = ctx.loader.resolve(id)
    let reloads = 0
    ctx.on('hmr/reload', () => { reloads += 1 })

    writeFileSync(filename, rollbackPluginSource(2))
    await state.replacementAttempted.promise
    await state.replacementDisposeStarted.promise
    await expect(observedWithin(state.restored.promise, 200)).resolves.toBe(false)
    expect(state.owners).toEqual(new Set(['generation-2']))

    state.releaseReplacementDispose.resolve(undefined)
    await expect(observedWithin(state.restored.promise, 2_000)).resolves.toBe(true)
    await entry.fiber!.await()

    expect(reloads).toBe(0)
    expect(state.mounts).toEqual([1, 2, 1])
    expect(state.disposeFinished).toEqual([1, 2])
    expect(state.overlaps).toEqual([])
    expect(state.owners).toEqual(new Set(['generation-1']))
    expect(ctx.get('hmrRollbackFixture')).toEqual({ generation: 1 })
  } finally {
    state.releaseReplacementDispose.resolve(undefined)
    await ctx.fiber.dispose()
    Reflect.deleteProperty(globalThis, ROLLBACK_STATE_KEY)
    rmSync(dir, { recursive: true, force: true })
  }
})

it('serializes module edits and applies the newest queued generation after quiescence', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hmr-module-coalesced-'))
  const filename = join(dir, 'plugin.mjs')
  const state: CoalescedState = {
    disposeFinished: [],
    disposeStarted: [],
    mounts: [],
    overlaps: [],
    oldDisposeStarted: Promise.withResolvers<undefined>(),
    owners: new Set(),
    releaseOldDispose: Promise.withResolvers<undefined>(),
    thirdMounted: Promise.withResolvers<undefined>(),
  }
  ;(globalThis as unknown as Record<symbol, CoalescedState>)[COALESCED_STATE_KEY] = state
  writeFileSync(filename, coalescedPluginSource(1))
  const ctx = await bootHmr(dir)
  try {
    const id = await ctx.loader.create({ name: './plugin.mjs' })
    await ctx.loader.await()
    const entry = ctx.loader.resolve(id)
    const events: Array<{ runtimesPresent: boolean; size: number }> = []
    const secondReload = Promise.withResolvers<undefined>()
    ctx.on('hmr/reload', (reloads) => {
      events.push({
        runtimesPresent: [...reloads.values()].every(reload => reload.runtime !== undefined),
        size: reloads.size,
      })
      if (events.length === 2) secondReload.resolve(undefined)
    })

    writeFileSync(filename, coalescedPluginSource(2))
    await state.oldDisposeStarted.promise
    // Let chokidar commit the first polling observation before changing the
    // same path again; generation 1 remains deliberately blocked throughout.
    await new Promise(resolve => setTimeout(resolve, 50))
    writeFileSync(filename, coalescedPluginSource(3))

    // A later watcher event must queue behind the generation-2 transaction;
    // it cannot publish an empty success while generation 1 still owns state.
    await expect(observedWithin(secondReload.promise, 200)).resolves.toBe(false)
    expect(events).toEqual([])
    expect(state.mounts).toEqual([1])
    expect(state.owners).toEqual(new Set(['generation-1']))

    state.releaseOldDispose.resolve(undefined)
    await state.thirdMounted.promise
    await secondReload.promise
    await entry.fiber!.await()

    expect(events).toEqual([
      { runtimesPresent: true, size: 1 },
      { runtimesPresent: true, size: 1 },
    ])
    expect(state.mounts).toEqual([1, 2, 3])
    expect(state.disposeStarted).toEqual([1, 2])
    expect(state.disposeFinished).toEqual([1, 2])
    expect(state.overlaps).toEqual([])
    expect(state.owners).toEqual(new Set(['generation-3']))
    expect(ctx.get('hmrCoalescedFixture')).toEqual({ generation: 3 })
  } finally {
    state.releaseOldDispose.resolve(undefined)
    await ctx.fiber.dispose()
    Reflect.deleteProperty(globalThis, COALESCED_STATE_KEY)
    rmSync(dir, { recursive: true, force: true })
  }
})
