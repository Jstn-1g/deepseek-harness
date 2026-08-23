import { Context, Service, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import type { Dict } from '@deepseek-ai/cosmokit'
import { ModuleLoader, type ModuleJob, type ResolveResult } from '@deepseek-ai/cordis-plugin-loader'
import type { Include } from '@deepseek-ai/cordis-plugin-include'
import { FSWatcher, watch, type ChokidarOptions } from 'chokidar'
import { dirname, relative, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { handleError } from './error.ts'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import picomatch from 'picomatch'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/cordis' {
  interface Context {
    hmr: Hmr
  }

  interface Events {
    'hmr/change'(url: string): void
    'hmr/reload'(reloads: Map<Plugin, Reload>): void
    /**
     * A watched config-file refresh failed.
     * @param filename - Absolute path observed by HMR.
     * @param error - Normalized refresh failure.
     * @mode parallel
     */
    'hmr/config-update-failed'(filename: string, error: Error): Promise<void> | void
  }
}

/**
 * Recursively collect all module dependencies from a ModuleJob.
 * Skips node: builtins and node_modules to focus on user code.
 */
async function loadDependencies(job: ModuleJob, ignored = new Set<string>()) {
  const dependencies = new Set<string>()
  async function traverse(job: ModuleJob) {
    if (ignored.has(job.url) || dependencies.has(job.url)) return
    if (job.url.startsWith('node:') || job.url.includes('/node_modules/')) return
    dependencies.add(job.url)
    const children = await job.linked
    await Promise.all(Array.prototype.map.call(children, traverse))
  }
  await traverse(job)
  return dependencies
}

interface Reload {
  filename: string
  runtime?: Plugin.Runtime
}

interface ConfigRefresh {
  dirty: boolean
  running?: Promise<void>
}

interface ConfigRegistration {
  watcher: FSWatcher
}

interface ModuleReloadState {
  dirty: boolean
  files: Set<string>
  running?: Promise<void>
  stopped: boolean
}

async function findWatchRoot(filename: string): Promise<{ filename: string; root: string; depth: number }> {
  let root = dirname(filename)
  let depth = 0
  while (true) {
    try {
      if (!(await stat(root)).isDirectory()) throw new Error(`config watch parent is not a directory: ${root}`)
      const canonicalRoot = await realpath(root)
      return {
        filename: resolve(canonicalRoot, relative(root, filename)),
        root: canonicalRoot,
        depth,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(root)
      if (parent === root) throw error
      root = parent
      depth += 1
    }
  }
}

class Hmr extends Service {
  static inject = ['loader', 'timer']

  public baseDir: string

  private internal: ModuleLoader
  private watcher!: FSWatcher
  private readonly configs = new Map<string, ConfigRegistration>()
  private readonly configRefreshes = new WeakMap<object, ConfigRefresh>()
  private readonly refreshTasks = new Set<Promise<void>>()

  /**
   * Changes from externals will always trigger a full reload.
   * Externals are the dependency tree of the CLI worker entry point.
   */
  private externals!: Set<string>

  /** Stashed file changes waiting to be processed */
  private stashed = new Set<string>()
  private readonly moduleReload: ModuleReloadState = {
    dirty: false,
    files: new Set(),
    stopped: false,
  }

  constructor(ctx: Context, public config: Hmr.Config) {
    super(ctx, 'hmr')
    if (!this.ctx.loader.internal) {
      throw new Error('--expose-internals is required for HMR service')
    }
    this.internal = this.ctx.loader.internal
    this.baseDir = fileURLToPath(new URL(config.base || '.', ctx.baseUrl))
  }

  /**
   * Watch one exact config path outside the configured module roots.
   * @param filename - Config path, resolved against the HMR base directory.
   * @param refresh - Refresh callback run serially on add, change, or unlink.
   * @returns an asynchronous disposer once the exact watch is ready.
   * @throws when HMR is inactive, the path is already registered, or watcher startup fails.
   */
  async registerConfig(filename: string, refresh: () => Promise<void> | void): Promise<() => Promise<void>> {
    if (!this.watcher) throw new Error('HMR is not active')
    filename = resolve(this.baseDir, filename)
    const target = await findWatchRoot(filename)
    const watchFilename = target.filename
    if (this.configs.has(watchFilename)) throw new Error(`config path already registered: ${filename}`)

    const { root, depth } = target
    const watcher = watch(root, {
      ...this.config,
      cwd: undefined,
      depth,
      ignored: undefined,
      ignoreInitial: false,
    })
    const registration = { watcher }
    this.configs.set(watchFilename, registration)
    const onChange = (path: string) => {
      const observed = resolve(path)
      if (observed !== filename && observed !== watchFilename) return
      this.refreshConfig(registration, filename, refresh)
    }
    watcher.on('add', onChange)
    watcher.on('change', onChange)
    watcher.on('unlink', onChange)

    const ready = Promise.withResolvers<void>()
    let readyState: 'pending' | 'resolved' | 'rejected' = 'pending'
    watcher.once('ready', () => {
      readyState = 'resolved'
      ready.resolve()
    })
    watcher.on('error', (error) => {
      if (readyState === 'pending') {
        readyState = 'rejected'
        ready.reject(error)
      } else {
        this.ctx.logger.warn(error)
      }
    })

    try {
      await ready.promise
      return this.ctx.effect(() => async () => {
        if (this.configs.get(watchFilename) === registration) this.configs.delete(watchFilename)
        await watcher.close()
        await this.configRefreshes.get(registration)?.running
      }, 'hmr.registerConfig()')
    } catch (error) {
      this.configs.delete(watchFilename)
      await watcher.close()
      throw error
    }
  }

  /**
   * Resolve a module specifier to a URL, compatible with Node 22-24.
   */
  private async _resolve(specifier: string, parentURL: string, attrs: ImportAttributes): Promise<ResolveResult> {
    switch (this.internal.version) {
      case 'v1': return await this.internal.resolve(specifier, parentURL, attrs)
      case 'v2': return this.internal.resolveSync(parentURL, { specifier, attributes: attrs })
    }
  }

  async* [Service.init]() {
    let requestModuleReload: ((() => void) & { dispose(): void }) | undefined
    yield async () => {
      this.moduleReload.stopped = true
      requestModuleReload?.dispose()
      this.stashed.clear()
      await this.watcher?.close()
      await Promise.allSettled([...this.configs.values()].map(registration => registration.watcher.close()))
      this.configs.clear()
      await Promise.allSettled([...this.refreshTasks])
    }

    const { loader } = this.ctx
    const { root, ignored } = this.config
    if (!this.config.base) {
      this.ctx.logger.info('watching %o', root)
    } else {
      this.ctx.logger.info('watching %o in %s', root, this.baseDir)
    }

    const match = picomatch(ignored)
    const watchBaseDir = await realpath(this.baseDir)

    // Collect externals before opening the watcher so every post-ready change
    // is observed by listeners that already have their classification state.
    const mainUrl = pathToFileURL(resolve(process.argv[1])).href
    const mainJob = this.internal.loadCache.get(mainUrl)
    if (mainJob) {
      this.externals = await loadDependencies(mainJob)
    } else {
      this.externals = new Set()
    }

    this.watcher = watch(root, {
      ...this.config,
      cwd: watchBaseDir,
      ignored: path => match(relative(watchBaseDir, path)),
      // The initial scan re-announces files the boot just consumed: an `add`
      // for a config file refreshes an include whose initial apply may still
      // be in flight, and a failing apply then rolls this plugin back while
      // the scan-triggered refresh waits on that apply — a teardown deadlock
      // that strands boot without a diagnostic. Only events after the scan
      // matter here; `registerConfig` keeps its own initial scan because a
      // user patch layer present at registration must apply once.
      ignoreInitial: true,
    })

    requestModuleReload = this.ctx.debounce(() => this.queueModuleReload(), this.config.debounce)

    const onChange = (kind: 'add' | 'change' | 'unlink', path: string) => {
      this.ctx.logger.debug('%s detected at %C', kind, path)
      const filename = resolve(watchBaseDir, path)
      const configuredFilename = resolve(this.baseDir, path)
      // Config reload: the file is a loader config file (e.g. cordis.yml).
      for (const entry of loader.entries()) {
        const include = entry.subtree as Include | undefined
        if (include?.filename !== filename && include?.filename !== configuredFilename) continue
        this.refreshConfig(include, include.filename, () => include.refresh())
        return
      }

      if (kind !== 'change') return
      const url = pathToFileURL(filename).href

      // Full reload: the changed file is part of the framework
      if (this.externals.has(url)) return loader.exit()

      // Partial reload: the file is in the ESM loadCache
      // In Node 24, both CJS and ESM modules imported via import() end up
      // in loadCache, so this check covers all module formats.
      if (loader.internal!.loadCache.has(url) || this.moduleReload.files.has(url)) {
        this.stashed.add(url)
        requestModuleReload?.()
        return
      }

      this.ctx.emit('hmr/change', url)
    }
    this.watcher.on('add', path => onChange('add', path))
    this.watcher.on('change', path => onChange('change', path))
    this.watcher.on('unlink', path => onChange('unlink', path))

    const ready = Promise.withResolvers<void>()
    let readyState: 'pending' | 'resolved' | 'rejected' = root.length === 0 ? 'resolved' : 'pending'
    if (root.length === 0) {
      ready.resolve()
    } else {
      this.watcher.once('ready', () => {
        readyState = 'resolved'
        ready.resolve()
      })
    }
    this.watcher.on('error', (error) => {
      if (readyState === 'pending') {
        readyState = 'rejected'
        ready.reject(error)
      } else {
        this.ctx.logger.warn(error)
      }
    })
    await ready.promise
  }

  private refreshConfig(key: object, filename: string, refresh: () => Promise<void> | void) {
    const state = this.configRefreshes.get(key) ?? { dirty: false }
    this.configRefreshes.set(key, state)
    state.dirty = true
    if (state.running) return
    const task = (async () => {
      do {
        state.dirty = false
        try {
          await refresh()
        } catch (reason) {
          const error = reason instanceof Error ? reason : new Error(String(reason), { cause: reason })
          this.ctx.logger.warn('config reload at %C failed', filename)
          this.ctx.logger.warn(error)
          try {
            await this.ctx.parallel('hmr/config-update-failed', filename, error)
          } catch (rejection) {
            this.ctx.logger.warn(rejection)
          }
        }
      } while (state.dirty)
    })().finally(() => {
      state.running = undefined
      this.refreshTasks.delete(task)
    })
    state.running = task
    this.refreshTasks.add(task)
  }

  private reportModuleReloadError(reason: unknown) {
    try {
      handleError(this.ctx, reason)
    } catch {
      // The reporter itself failed. Keep the watcher task contained so an
      // asynchronous debounce callback cannot escape as an unhandled rejection.
    }
  }

  private queueModuleReload() {
    const state = this.moduleReload
    if (state.stopped) return
    state.dirty = true
    if (state.running) return
    const task = (async () => {
      do {
        state.dirty = false
        const stashed = this.stashed
        this.stashed = new Set()
        state.files = new Set(stashed)
        try {
          await this.partialReload(stashed)
        } catch (reason) {
          this.reportModuleReloadError(reason)
        } finally {
          state.files.clear()
        }
      } while (state.dirty && !state.stopped)
    })().catch(reason => this.reportModuleReloadError(reason)).finally(() => {
      state.running = undefined
      this.refreshTasks.delete(task)
    })
    state.running = task
    this.refreshTasks.add(task)
  }

  // hide stack trace from HMR
  getOuterStack = (): string[] => [
    // '    at HMR.partialReload (<anonymous>)',
  ]

  async getLinked(url: string) {
    const job = this.internal.loadCache.get(url)
    if (!job) return []
    const linked = await job.linked
    return Array.prototype.map.call(linked, (job: ModuleJob) => job.url) as string[]
  }

  /**
   * Classify changed files into accepted (should reload) and declined (should not).
   *
   * A file is accepted if it's directly changed (stashed) or if any of its
   * dependents are accepted. A file is declined if all its dependents are
   * declined or if it's an external.
   */
  private async analyzeChanges(stashed: ReadonlySet<string>) {
    const pending: string[] = []

    const accepted = new Set(stashed)
    const declined = new Set(this.externals)

    const isExcluded = (url: string) => url.startsWith('node:') || url.includes('/node_modules/')

    await Promise.all([...stashed].map(async (url) => {
      const children = await this.getLinked(url)
      for (const child of children) {
        if (accepted.has(child) || declined.has(child) || isExcluded(child)) continue
        pending.push(child)
      }
    }))

    while (pending.length) {
      let index = 0, hasUpdate = false
      while (index < pending.length) {
        const url = pending[index]
        const children = await this.getLinked(url)
        let isDeclined = true, isAccepted = false
        for (const child of children) {
          if (declined.has(child) || isExcluded(child)) continue
          if (accepted.has(child)) {
            isAccepted = true
            break
          } else {
            isDeclined = false
            if (!pending.includes(child)) {
              hasUpdate = true
              pending.push(child)
            }
          }
        }
        if (isAccepted || isDeclined) {
          hasUpdate = true
          pending.splice(index, 1)
          if (isAccepted) {
            accepted.add(url)
          } else {
            declined.add(url)
          }
        } else {
          index++
        }
      }
      if (!hasUpdate) break
    }

    for (const url of pending) {
      declined.add(url)
    }
    return { accepted, declined }
  }

  private async partialReload(stashed: ReadonlySet<string>) {
    const { accepted, declined } = await this.analyzeChanges(stashed)
    for (const url of accepted) this.moduleReload.files.add(url)

    const pending = new Map<ModuleJob, Plugin>()
    const reloads = new Map<Plugin, Reload>()

    // Build a map of plugin names per config tree URL.
    // Plugin entry files are treated as atomic reload units.
    const nameMap: Dict<Set<string>> = Object.create(null)
    for (const entry of this.ctx.loader.entries()) {
      (nameMap[entry.parent.tree.ctx.baseUrl!] ??= new Set()).add(entry.options.name)
    }

    // Resolve each plugin name to its file URL and check if it needs reload
    for (const baseUrl in nameMap) {
      for (const name of nameMap[baseUrl]) {
        try {
          const { url } = await this._resolve(name, baseUrl, {})
          if (declined.has(url)) continue
          const job = this.internal.loadCache.get(url)
          const plugin = this.ctx.loader.unwrapExports(job?.module?.getNamespace())
          if (!job || !plugin) continue
          pending.set(job, plugin)
          declined.add(url)
        } catch (err) {
          this.ctx.logger.warn(err)
        }
      }
    }

    // Check each pending plugin's dependency tree for accepted files
    for (const [job, plugin] of pending) {
      declined.delete(job.url)
      const dependencies = [...await loadDependencies(job, declined)]
      declined.add(job.url)

      if (!dependencies.some(dep => accepted.has(dep))) continue
      dependencies.forEach(dep => accepted.add(dep))

      reloads.set(plugin, {
        filename: job.url,
        runtime: this.ctx.registry.get(plugin),
      })
    }

    // A watcher event can arrive while the corresponding cache slots are
    // temporarily absent. Keep every file owned by this transaction
    // classifiable until it settles so that later edits join the next batch.
    for (const url of accepted) this.moduleReload.files.add(url)

    /**
     * Clear module caches for all accepted files before re-importing.
     *
     * We need to clear both:
     * 1. ESM loadCache — managed by Node's internal ModuleLoader
     * 2. CJS Module._cache — for CJS modules that were imported via import()
     *
     * In Node 24, CJS modules loaded via import() appear in both caches.
     * If we only clear loadCache, the CJS cache may serve stale modules.
     *
     * We use Map.prototype methods directly on loadCache because:
     * - In Node 22/23, loadCache is a plain Map<url, ModuleJob>
     * - In Node 24, loadCache is a LoadCache extends Map<url, { [type]: ModuleJob }>
     *   where .delete() only sets the type slot to undefined (doesn't remove the entry)
     * Using Map.prototype.delete ensures complete removal in both versions.
     */
    const esmBackup: Dict = Object.create(null)
    const cjsBackup: Dict = Object.create(null)
    const require = createRequire(import.meta.url)
    for (const filename of accepted) {
      // Backup and clear ESM loadCache
      const job = Map.prototype.get.call(this.internal.loadCache, filename)
      esmBackup[filename] = job
      Map.prototype.delete.call(this.internal.loadCache, filename)

      // Backup and clear CJS Module._cache
      try {
        const filepath = fileURLToPath(filename)
        if (require.cache[filepath]) {
          cjsBackup[filepath] = require.cache[filepath]
          delete require.cache[filepath]
        }
      } catch {
        // filename might not be a file: URL (e.g. node: protocol), ignore
      }
    }

    const rollback = () => {
      for (const filename in esmBackup) {
        Map.prototype.set.call(this.internal.loadCache, filename, esmBackup[filename])
      }
      for (const filepath in cjsBackup) {
        require.cache[filepath] = cjsBackup[filepath]
      }
    }

    // Attempt to re-import all plugin entry files
    const attempts: Dict = {}
    try {
      for (const [, { filename }] of reloads) {
        attempts[filename] = this.ctx.loader.unwrapExports(await this.ctx.loader.import(filename, this.getOuterStack))
      }
    } catch (e) {
      handleError(this.ctx, e)
      return rollback()
    }

    const reload = (plugin: Plugin, runtime: Plugin.Runtime) => {
      const fibers: Fiber[] = []
      for (const oldFiber of runtime.fibers) {
        const fiber = oldFiber.parent.registry.plugin(plugin, oldFiber._config, this.getOuterStack)
        fiber.entry = oldFiber.entry
        if (fiber.entry) fiber.entry.fiber = fiber
        fibers.push(fiber)
      }
      return fibers
    }

    const awaitDisposal = async (fibers: readonly Fiber[]) => {
      await Promise.all(fibers.map(async (fiber) => {
        // registry.delete() owns the first disposer call. Public disposer
        // calls are single-shot, so join the fiber's lifecycle work directly
        // without rethrowing a startup error from the generation being retired.
        while (fiber.inertia) await fiber.inertia
      }))
    }

    const awaitActivation = async (fibers: readonly Fiber[]) => {
      const results = await Promise.allSettled(fibers.map(fiber => fiber.await()))
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'HMR replacement fibers failed')
    }

    const records = [...reloads].flatMap(([plugin, { filename, runtime }]) => runtime
      ? [{ plugin, filename, runtime, path: relative(this.baseDir, fileURLToPath(filename)) }]
      : [])
    const retired: typeof records = []
    const attemptedFibers: Fiber[] = []
    const activatedReloads = new Map<Plugin, Reload>()
    let oldBatchQuiescent = false
    try {
      const oldFibers: Fiber[] = []
      let disposalFailure: unknown
      for (const record of records) {
        const fibers = [...record.runtime.fibers]
        try {
          if (this.ctx.registry.get(record.plugin) !== record.runtime) {
            throw new Error('HMR plugin runtime changed before disposal')
          }
          const runtime = this.ctx.registry.delete(record.plugin)
          if (runtime !== record.runtime) throw new Error('HMR plugin runtime changed before disposal')
          retired.push(record)
          oldFibers.push(...fibers)
        } catch (err) {
          this.ctx.logger.warn('failed to dispose plugin at %C', record.path)
          this.ctx.logger.warn(err)
          disposalFailure ??= err
        }
      }
      await awaitDisposal(oldFibers)
      oldBatchQuiescent = true
      if (disposalFailure) throw disposalFailure

      const replacements: Array<{ fibers: Fiber[]; path: string }> = []
      for (const { plugin, filename, runtime, path } of records) {
        try {
          const fibers = reload(attempts[filename], runtime)
          attemptedFibers.push(...fibers)
          replacements.push({ fibers, path })
          if (fibers.length > 0) activatedReloads.set(plugin, { filename, runtime })
        } catch (err) {
          this.ctx.logger.warn('failed to reload plugin at %C', path)
          this.ctx.logger.warn(err)
          throw err
        }
      }

      const activationResults = await Promise.allSettled(
        replacements.map(({ fibers }) => awaitActivation(fibers)),
      )
      const activationFailures: unknown[] = []
      activationResults.forEach((result, index) => {
        if (result.status === 'fulfilled') return
        const path = replacements[index]!.path
        this.ctx.logger.warn('failed to reload plugin at %C', path)
        this.ctx.logger.warn(result.reason)
        activationFailures.push(result.reason)
      })
      if (activationFailures.length === 1) throw activationFailures[0]
      if (activationFailures.length > 1) {
        throw new AggregateError(activationFailures, 'HMR replacement plugins failed')
      }
      for (const { path } of records) this.ctx.logger.info('reload plugin at %C', path)
    } catch {
      // Rollback: retire every attempted replacement before restoring the
      // previous cache and plugin generation as one lifecycle batch.
      const replacementFibers = new Set(attemptedFibers)
      for (const { filename } of retired) {
        try {
          const runtime = this.ctx.registry.get(attempts[filename])
          if (!runtime) continue
          for (const fiber of runtime.fibers) replacementFibers.add(fiber)
          this.ctx.registry.delete(attempts[filename])
        } catch (err) {
          this.ctx.logger.warn(err)
        }
      }
      let replacementBatchQuiescent = false
      try {
        await awaitDisposal([...replacementFibers])
        replacementBatchQuiescent = true
      } catch (err) {
        this.ctx.logger.warn(err)
      } finally {
        // Candidate disposers run against their own module generation. Cache
        // restoration is unconditional even when that cleanup itself fails.
        rollback()
      }
      if (!oldBatchQuiescent || !replacementBatchQuiescent) return

      const restorations: Array<{ fibers: Fiber[]; path: string }> = []
      for (const { plugin, runtime, path } of retired) {
        try {
          restorations.push({ fibers: reload(plugin, runtime), path })
        } catch (err) {
          this.ctx.logger.warn('failed to restore plugin at %C', path)
          this.ctx.logger.warn(err)
        }
      }
      const restorationResults = await Promise.allSettled(
        restorations.map(({ fibers }) => awaitActivation(fibers)),
      )
      restorationResults.forEach((result, index) => {
        if (result.status === 'fulfilled') return
        this.ctx.logger.warn('failed to restore plugin at %C', restorations[index]!.path)
        this.ctx.logger.warn(result.reason)
      })
      return
    }

    if (activatedReloads.size > 0 && !this.moduleReload.stopped) {
      this.ctx.emit('hmr/reload', activatedReloads)
    }
  }
}

namespace Hmr {
  export interface Config extends ChokidarOptions {
    base?: string
    root: string[]
    debounce: number
    ignored: string[]
  }

  export const Config: z<Config> = z.object({
    base: z.string(),
    root: z.array(String).role('table').default(['.']),
    ignored: z.array(String).role('table').default([
      '**/node_modules',
      '**/.*',
      'cache',
      'data',
    ]),
    debounce: z.natural().role('ms').default(100),
  })
  // [deepseek-harness] vendored modification: removed `.i18n({ 'en-US': enUS, 'zh-CN': zhCN })`
  // and the corresponding `./locales/*.yml` imports, to avoid a runtime YAML import hook
  // (@cordisjs/unyaml) that we don't vendor. See vendor/README.md.
}

export default Hmr
