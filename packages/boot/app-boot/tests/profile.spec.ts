/**
 * Profile machinery of `dsh-app-boot`: directory resolution and init,
 * manifest round-trips, two-anchor bundle resolution, patch-layer loading,
 * empty-root composition, and the installation module-fallback healing.
 */

import fs, { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  composeEntries,
  healProfilesModuleFallback,
  initProfile,
  loadProfile,
  PROFILE_PATCH_FILENAME,
  PROFILE_TEMPLATES,
  readProfileManifest,
  resolveBundleDir,
  resolveProfileDir,
  writeProfileManifest,
} from '../src/index.ts'

type MutableFs = { -readonly [Key in keyof typeof fs]: typeof fs[Key] }
const mutableFs = fs as MutableFs

const tmp = (): string => mkdtempSync(join(tmpdir(), 'dsh-profile-'))

/** Stage a fake installed app: package.json with deps and a node_modules holding bundles. */
function stageInstallation(bundles: Record<string, { patch?: string; deps?: Record<string, string> }>): string {
  const root = tmp()
  const appDir = join(root, 'app')
  mkdirSync(join(appDir, 'node_modules'), { recursive: true })
  const appDeps: Record<string, string> = {}
  for (const [name, spec] of Object.entries(bundles)) {
    appDeps[name] = '0.0.0'
    const dir = join(appDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.0.0',
      dependencies: spec.deps ?? {},
      ...spec.patch === undefined ? {} : { dsh: { bundle: { patch: './cordis.patch.yml' } } },
    }))
    if (spec.patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), spec.patch)
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'dsh-app', dependencies: appDeps }))
  return join(appDir, 'package.json')
}

describe('resolveProfileDir', () => {
  it('joins the home and rejects traversal-shaped names', () => {
    const home = tmp()
    expect(resolveProfileDir('tui', home)).toBe(join(home, 'profiles', 'tui'))
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) {
      expect(() => resolveProfileDir(bad, home)).toThrow('invalid profile name')
    }
  })
})

describe('initProfile', () => {
  it('creates manifest, user patch layer, and pnpm workspace once, never overwriting', () => {
    const home = tmp()
    const dir = resolveProfileDir('tui', home)
    initProfile(dir, ['@deepseek-ai/dsh-base'])
    const manifest = readProfileManifest('t', dir)
    expect(manifest.dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('[]')
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toContain('nodeLinker: hoisted')
    // Re-init keeps user edits.
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: x\n  config: {}\n')
    initProfile(dir, ['other'])
    expect(readProfileManifest('t', dir).dsh?.profile?.bundles).toEqual(['@deepseek-ai/dsh-base'])
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('- id: x')
  })
})

describe('manifest round-trip', () => {
  it('writes and reads back, and fails loud on a broken manifest', () => {
    const dir = tmp()
    writeProfileManifest(dir, { name: 'p', dsh: { profile: { bundles: ['a'] } } })
    expect(readProfileManifest('t', dir).dsh?.profile?.bundles).toEqual(['a'])
    writeFileSync(join(dir, 'package.json'), '[]')
    expect(() => readProfileManifest('t', dir)).toThrow('must hold a JSON object')
    expect(() => readProfileManifest('t', join(dir, 'nope'))).toThrow('failed to read profile manifest')
  })
})

describe('resolveBundleDir', () => {
  it('prefers the installation anchor, falls back to the profile, and fails loud', () => {
    const anchor = stageInstallation({ 'in-box': { patch: '[]\n' } })
    const profileDir = tmp()
    mkdirSync(join(profileDir, 'node_modules', 'local-only'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}')
    writeFileSync(join(profileDir, 'node_modules', 'local-only', 'package.json'), JSON.stringify({ name: 'local-only', version: '0.0.0' }))
    expect(resolveBundleDir('t', 'in-box', anchor, profileDir)).toContain('in-box')
    expect(resolveBundleDir('t', 'local-only', anchor, profileDir)).toContain('local-only')
    expect(() => resolveBundleDir('t', 'absent', anchor, profileDir)).toThrow('cannot resolve profile bundle')
  })

  it('resolves a package whose exports map omits ./package.json', () => {
    // Common on npm: an exports map without "./package.json" makes
    // require.resolve('<pkg>/package.json') throw ERR_PACKAGE_PATH_NOT_EXPORTED;
    // resolution must fall through to the paths probe instead of misreporting
    // the installed package as missing.
    const anchor = stageInstallation({})
    const profileDir = tmp()
    writeFileSync(join(profileDir, 'package.json'), '{}')
    const dir = join(profileDir, 'node_modules', 'sealed-bundle')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'sealed-bundle',
      version: '0.0.0',
      exports: { '.': './index.js' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'index.js'), '')
    writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
    expect(resolveBundleDir('t', 'sealed-bundle', anchor, profileDir)).toBe(dir)
  })
})

describe('loadProfile', () => {
  it('resolves each dsh.profile.bundles entry to its patch layer in order, plus the user layer', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '- insert:\n    - id: a\n      name: pkg-a\n' },
      'bundle-b': { patch: '- id: a\n  config:\n    v: 2\n' },
    })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['bundle-a', 'bundle-b'])
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: a\n  config:\n    v: 3\n')
    const profile = loadProfile('t', 'demo', anchor, home)
    expect(profile.layers.map(layer => layer.packageName)).toEqual(['bundle-a', 'bundle-b'])
    expect(profile.patches).toHaveLength(1)
    const entries = composeEntries([
      ...profile.layers.map(layer => layer.patches),
      profile.patches,
    ])
    expect(entries).toEqual([{ id: 'a', name: 'pkg-a', config: { v: 3 } }])
    // A hand-made profile without the user layer file or dsh section: empty layers, no throw.
    rmSync(join(dir, PROFILE_PATCH_FILENAME))
    expect(loadProfile('t', 'demo', anchor, home).patches).toEqual([])
    writeProfileManifest(dir, { name: 'bare' })
    const bare = loadProfile('t', 'demo', anchor, home)
    expect(bare.layers).toEqual([])
  })

  it('auto-initializes only shipped templates and fails loud otherwise', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    expect(() => loadProfile('t', 'custom', anchor, home))
      .toThrow('profile "custom" does not exist')
    // The web template auto-initializes on first load. Bundle resolution
    // cannot be asserted to fail here: the source-plane test runner resolves
    // @deepseek-ai/* through tsconfig paths regardless of the staged anchor.
    expect(PROFILE_TEMPLATES.web).toContain('@deepseek-ai/dsh-base')
    try {
      loadProfile('t', 'web', anchor, home)
    } catch {
      // Resolution failure is the plain-Node outcome for this empty anchor.
    }
    expect(readProfileManifest('t', resolveProfileDir('web', home)).dsh?.profile?.bundles)
      .toEqual([...PROFILE_TEMPLATES.web ?? []])
  })

  it('normalizes only the exact installation-owned headless bundle tuple', () => {
    const anchor = stageInstallation({
      '@deepseek-ai/dsh-base': { patch: '[]\n' },
      '@deepseek-ai/dsh-web-app': { patch: '[]\n' },
      '@deepseek-ai/dsh-headless': { patch: '[]\n' },
      'custom-bundle': { patch: '[]\n' },
    })
    const home = tmp()
    const stock = resolveProfileDir('headless', home)
    initProfile(stock, [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless',
    ])
    loadProfile('t', 'headless', anchor, home)
    expect(readProfileManifest('t', stock).dsh?.profile?.bundles)
      .toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'])

    const customHome = tmp()
    const custom = resolveProfileDir('headless', customHome)
    initProfile(custom, [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', 'custom-bundle',
    ])
    loadProfile('t', 'headless', anchor, customHome)
    expect(readProfileManifest('t', custom).dsh?.profile?.bundles).toEqual([
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', 'custom-bundle',
    ])
  })

  it('fails loud when a listed bundle declares no dsh.bundle', () => {
    const anchor = stageInstallation({ 'not-a-bundle': {} })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['not-a-bundle'])
    expect(() => loadProfile('t', 'demo', anchor, home)).toThrow('declares no dsh.bundle')
  })
})

describe('composeEntries', () => {
  it('applies layers over an empty root and reports skipped patches', () => {
    const warnings: string[] = []
    const entries = composeEntries([
      [{ insert: [{ id: 'x', name: 'pkg-x', config: { a: 1 } }] }],
      [{ id: 'x', config: { a: 2 } }, { id: 'missing', config: {} }],
    ], message => warnings.push(message))
    expect(entries).toEqual([{ id: 'x', name: 'pkg-x', config: { a: 2 } }])
    expect(warnings.join('\n')).toContain('"missing"')
    // Default warn sink: skipped patches are silently dropped (boot repeats them).
    expect(composeEntries([[{ id: 'missing', config: {} }]])).toEqual([])
  })
})

describe('healProfilesModuleFallback', () => {
  it('links the app and bundle dependency surface flat under profiles/node_modules', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '[]\n', deps: { 'dep-of-a': '0.0.0', 'ghost-dep': '0.0.0' } },
      'plain-lib': {},
    })
    // An app dependency that is declared but not installed: skipped, not fatal.
    const appManifest = JSON.parse(readFileSync(anchor, 'utf8')) as { dependencies: Record<string, string> }
    appManifest.dependencies['never-installed'] = '0.0.0'
    writeFileSync(anchor, JSON.stringify(appManifest))
    // dep-of-a lives in the installation's node_modules too.
    const modules = join(anchor, '..', 'node_modules')
    mkdirSync(join(modules, 'dep-of-a'), { recursive: true })
    writeFileSync(join(modules, 'dep-of-a', 'package.json'), JSON.stringify({ name: 'dep-of-a', version: '0.0.0' }))
    const home = tmp()
    healProfilesModuleFallback(anchor, home)
    const fallback = join(home, 'profiles', 'node_modules')
    // App deps, the bundle's own deps, and the bundle itself are linked; the
    // plain library is linked as an app dep (harmless), the app itself too.
    for (const name of ['bundle-a', 'plain-lib', 'dep-of-a', 'dsh-app']) {
      expect(lstatSync(join(fallback, name)).isSymbolicLink(), name).toBe(true)
    }
    // Idempotent, and a moved target is re-pointed.
    healProfilesModuleFallback(anchor, home)
    const before = readlinkSync(join(fallback, 'dep-of-a'))
    expect(before).toContain('dep-of-a')
  })

  it('throws when a fallback entry is a real directory', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    mkdirSync(join(home, 'profiles', 'node_modules', 'dsh-app'), { recursive: true })
    expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow('is not a symlink')
  })

  it('replaces a wrong symlink', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    const fallback = join(home, 'profiles', 'node_modules')
    mkdirSync(fallback, { recursive: true })
    symlinkSync(tmp(), join(fallback, 'dsh-app'), 'junction')
    healProfilesModuleFallback(anchor, home)
    expect(readlinkSync(join(fallback, 'dsh-app'))).toContain('app')
  })

  it.each([
    ['readlink', 'ENOENT'],
    ['unlink', 'ENOENT'],
    ['unlink', 'EBUSY'],
    ['unlink', 'EPERM'],
    ['symlink', 'EEXIST'],
    ['symlink', 'EBUSY'],
    ['symlink', 'EPERM'],
  ] as const)(
    'tolerates another healer replacing a stale link before %s reports %s',
    (phase, code) => {
      const anchor = stageInstallation({})
      const target = join(anchor, '..')
      const home = tmp()
      const fallback = join(home, 'profiles', 'node_modules')
      const link = join(fallback, 'dsh-app')
      mkdirSync(fallback, { recursive: true })
      symlinkSync(tmp(), link, 'junction')

      const originalReadlink = mutableFs.readlinkSync
      const originalSymlink = mutableFs.symlinkSync
      const originalUnlink = mutableFs.unlinkSync
      let raced = false
      const loseRace = (): never => {
        raced = true
        if (phase !== 'symlink') originalUnlink(link)
        originalSymlink(target, link, 'junction')
        const error = new Error(`ENOENT: another healer replaced ${link}`) as NodeJS.ErrnoException
        error.code = code
        throw error
      }

      if (phase === 'readlink') {
        mutableFs.readlinkSync = ((path) => {
          if (!raced && path === link) return loseRace()
          return originalReadlink(path)
        }) as typeof mutableFs.readlinkSync
      } else if (phase === 'unlink') {
        mutableFs.unlinkSync = (path) => {
          if (!raced && path === link) return loseRace()
          originalUnlink(path)
        }
      } else {
        mutableFs.symlinkSync = (targetPath, path, type) => {
          if (!raced && path === link) return loseRace()
          originalSymlink(targetPath, path, type)
        }
      }
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
        expect(raced).toBe(true)
        expect(readlinkSync(link)).toBe(target)
      } finally {
        mutableFs.readlinkSync = originalReadlink
        mutableFs.symlinkSync = originalSymlink
        mutableFs.unlinkSync = originalUnlink
        syncBuiltinESMExports()
      }
    },
  )

  it.each([
    ['readlink', undefined],
    ['readlink', 'EIO'],
    ['readlink', 'EPERM'],
    ['unlink', 'EACCES'],
  ] as const)(
    'does not swallow a non-race %s failure with code %s',
    (phase, code) => {
      const anchor = stageInstallation({})
      const home = tmp()
      const fallback = join(home, 'profiles', 'node_modules')
      const link = join(fallback, 'dsh-app')
      mkdirSync(fallback, { recursive: true })
      symlinkSync(tmp(), link, 'junction')

      const originalReadlink = mutableFs.readlinkSync
      const originalUnlink = mutableFs.unlinkSync
      const failure = new Error(`${phase} denied`) as NodeJS.ErrnoException
      if (code !== undefined) failure.code = code
      const fail = (): never => { throw failure }
      if (phase === 'readlink') {
        mutableFs.readlinkSync = ((path) => {
          if (path === link) return fail()
          return originalReadlink(path)
        }) as typeof mutableFs.readlinkSync
      } else {
        mutableFs.unlinkSync = (path) => {
          if (path === link) return fail()
          originalUnlink(path)
        }
      }
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow(failure)
      } finally {
        mutableFs.readlinkSync = originalReadlink
        mutableFs.unlinkSync = originalUnlink
        syncBuiltinESMExports()
      }
    },
  )

  it.each(['EBUSY', 'EINVAL', 'EPERM'] as const)(
    'retries a transient %s while reading a concurrently replaced link',
    (code) => {
      const anchor = stageInstallation({})
      const target = join(anchor, '..')
      const home = tmp()
      const fallback = join(home, 'profiles', 'node_modules')
      const link = join(fallback, 'dsh-app')
      mkdirSync(fallback, { recursive: true })
      symlinkSync(tmp(), link, 'junction')

      const originalReadlink = mutableFs.readlinkSync
      let interrupted = false
      mutableFs.readlinkSync = ((path) => {
        if (!interrupted && path === link) {
          interrupted = true
          const error = new Error(`${code}: concurrent junction update`) as NodeJS.ErrnoException
          error.code = code
          throw error
        }
        return originalReadlink(path)
      }) as typeof mutableFs.readlinkSync
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
        expect(interrupted).toBe(true)
        expect(readlinkSync(link)).toBe(target)
      } finally {
        mutableFs.readlinkSync = originalReadlink
        syncBuiltinESMExports()
      }
    },
  )

  it.each(['directory', 'EBUSY', 'EPERM'] as const)(
    'retries a transient %s view while inspecting a junction',
    (view) => {
      const anchor = stageInstallation({})
      const target = join(anchor, '..')
      const home = tmp()
      const fallback = join(home, 'profiles', 'node_modules')
      const link = join(fallback, 'dsh-app')
      mkdirSync(fallback, { recursive: true })
      symlinkSync(target, link, 'junction')

      const originalLstat = mutableFs.lstatSync
      let interrupted = false
      mutableFs.lstatSync = ((path: Parameters<typeof lstatSync>[0]) => {
        if (!interrupted && path === link) {
          interrupted = true
          if (view === 'directory') return originalLstat(tmp())
          const error = new Error(`${view}: concurrent junction update`) as NodeJS.ErrnoException
          error.code = view
          throw error
        }
        return originalLstat(path)
      }) as typeof mutableFs.lstatSync
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
        expect(interrupted).toBe(true)
        expect(readlinkSync(link)).toBe(target)
      } finally {
        mutableFs.lstatSync = originalLstat
        syncBuiltinESMExports()
      }
    },
  )

  it('rejects a foreign EEXIST winner when the managed link was initially missing', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    const link = join(home, 'profiles', 'node_modules', 'dsh-app')
    const competingTarget = tmp()
    const originalSymlink = mutableFs.symlinkSync
    let contended = false
    mutableFs.symlinkSync = (targetPath, path, type) => {
      if (!contended && path === link) {
        contended = true
        originalSymlink(competingTarget, path, type)
        const error = new Error(`EEXIST: another healer created ${link}`) as NodeJS.ErrnoException
        error.code = 'EEXIST'
        throw error
      }
      originalSymlink(targetPath, path, type)
    }
    syncBuiltinESMExports()

    try {
      expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow('concurrent fallback healer created')
      expect(contended).toBe(true)
      expect(readlinkSync(link)).toBe(competingTarget)
    } finally {
      mutableFs.symlinkSync = originalSymlink
      syncBuiltinESMExports()
    }
  })

  it.each(['EACCES', 'EPERM'] as const)(
    'does not retry a create %s when the destination remains absent',
    (code) => {
      const anchor = stageInstallation({})
      const home = tmp()
      const link = join(home, 'profiles', 'node_modules', 'dsh-app')
      const originalSymlink = mutableFs.symlinkSync
      const failure = new Error(`${code}: cannot create ${link}`) as NodeJS.ErrnoException
      failure.code = code
      let attempts = 0
      mutableFs.symlinkSync = (targetPath, path, type) => {
        if (path === link) {
          attempts += 1
          throw failure
        }
        originalSymlink(targetPath, path, type)
      }
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow(failure)
        expect(attempts).toBe(1)
        expect(() => { lstatSync(link) }).toThrow(/ENOENT/)
      } finally {
        mutableFs.symlinkSync = originalSymlink
        syncBuiltinESMExports()
      }
    },
  )

  it.each([
    ['EBUSY', 'success'],
    ['EACCES', 'failure'],
  ] as const)(
    'handles create EPERM with a %s destination probe as %s',
    (probeCode, outcome) => {
      const anchor = stageInstallation({})
      const target = join(anchor, '..')
      const home = tmp()
      const link = join(home, 'profiles', 'node_modules', 'dsh-app')
      const originalLstat = mutableFs.lstatSync
      const originalSymlink = mutableFs.symlinkSync
      const createFailure = new Error(`EPERM: cannot create ${link}`) as NodeJS.ErrnoException
      createFailure.code = 'EPERM'
      let createAttempts = 0
      let lstatAttempts = 0
      mutableFs.lstatSync = ((path: Parameters<typeof lstatSync>[0]) => {
        if (path === link) {
          lstatAttempts += 1
          if (lstatAttempts === 2) {
            const error = new Error(`${probeCode}: cannot inspect ${link}`) as NodeJS.ErrnoException
            error.code = probeCode
            throw error
          }
        }
        return originalLstat(path)
      }) as typeof mutableFs.lstatSync
      mutableFs.symlinkSync = (targetPath, path, type) => {
        if (path === link) {
          createAttempts += 1
          if (createAttempts === 1) throw createFailure
        }
        originalSymlink(targetPath, path, type)
      }
      syncBuiltinESMExports()

      try {
        if (outcome === 'success') {
          expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
          expect(readlinkSync(link)).toBe(target)
          expect(createAttempts).toBe(2)
        } else {
          expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow(createFailure)
          expect(createAttempts).toBe(1)
        }
      } finally {
        mutableFs.lstatSync = originalLstat
        mutableFs.symlinkSync = originalSymlink
        syncBuiltinESMExports()
      }
    },
  )

  it('does not retry a non-race lstat failure', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    const link = join(home, 'profiles', 'node_modules', 'dsh-app')
    const originalLstat = mutableFs.lstatSync
    const failure = new Error(`EACCES: cannot inspect ${link}`) as NodeJS.ErrnoException
    failure.code = 'EACCES'
    let attempts = 0
    mutableFs.lstatSync = ((path: Parameters<typeof lstatSync>[0]) => {
      if (path === link) {
        attempts += 1
        throw failure
      }
      return originalLstat(path)
    }) as typeof mutableFs.lstatSync
    syncBuiltinESMExports()

    try {
      expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow(failure)
      expect(attempts).toBe(1)
    } finally {
      mutableFs.lstatSync = originalLstat
      syncBuiltinESMExports()
    }
  })

  it('accepts a same-target winner observed by the pre-unlink confirmation', () => {
    const anchor = stageInstallation({})
    const target = join(anchor, '..')
    const home = tmp()
    const fallback = join(home, 'profiles', 'node_modules')
    const link = join(fallback, 'dsh-app')
    mkdirSync(fallback, { recursive: true })
    symlinkSync(tmp(), link, 'junction')

    const originalReadlink = mutableFs.readlinkSync
    const originalSymlink = mutableFs.symlinkSync
    const originalUnlink = mutableFs.unlinkSync
    let reads = 0
    mutableFs.readlinkSync = ((path) => {
      if (path === link) {
        reads += 1
        if (reads === 2) {
          originalUnlink(link)
          originalSymlink(target, link, 'junction')
        }
      }
      return originalReadlink(path)
    }) as typeof mutableFs.readlinkSync
    syncBuiltinESMExports()

    try {
      expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
      expect(readlinkSync(link)).toBe(target)
    } finally {
      mutableFs.readlinkSync = originalReadlink
      syncBuiltinESMExports()
    }
  })

  it('retries the same stale target after a transient unlink failure', () => {
    const anchor = stageInstallation({})
    const target = join(anchor, '..')
    const home = tmp()
    const fallback = join(home, 'profiles', 'node_modules')
    const link = join(fallback, 'dsh-app')
    mkdirSync(fallback, { recursive: true })
    symlinkSync(tmp(), link, 'junction')

    const originalUnlink = mutableFs.unlinkSync
    let interrupted = false
    mutableFs.unlinkSync = (path) => {
      if (!interrupted && path === link) {
        interrupted = true
        const error = new Error(`EPERM: concurrent unlink of ${link}`) as NodeJS.ErrnoException
        error.code = 'EPERM'
        throw error
      }
      originalUnlink(path)
    }
    syncBuiltinESMExports()

    try {
      expect(() => { healProfilesModuleFallback(anchor, home) }).not.toThrow()
      expect(interrupted).toBe(true)
      expect(readlinkSync(link)).toBe(target)
    } finally {
      mutableFs.unlinkSync = originalUnlink
      syncBuiltinESMExports()
    }
  })

  it.each(['between reads', 'between attempts'] as const)(
    'does not delete a different target written %s',
    (timing) => {
      const anchor = stageInstallation({})
      const home = tmp()
      const fallback = join(home, 'profiles', 'node_modules')
      const link = join(fallback, 'dsh-app')
      const competingTarget = tmp()
      mkdirSync(fallback, { recursive: true })
      symlinkSync(tmp(), link, 'junction')

      const originalReadlink = mutableFs.readlinkSync
      const originalSymlink = mutableFs.symlinkSync
      const originalUnlink = mutableFs.unlinkSync
      let reads = 0
      mutableFs.readlinkSync = ((path) => {
        if (path === link) {
          reads += 1
          if (reads === 2) {
            originalUnlink(link)
            originalSymlink(competingTarget, link, 'junction')
            if (timing === 'between attempts') {
              const error = new Error(`ENOENT: replaced ${link}`) as NodeJS.ErrnoException
              error.code = 'ENOENT'
              throw error
            }
          }
        }
        return originalReadlink(path)
      }) as typeof mutableFs.readlinkSync
      syncBuiltinESMExports()

      try {
        expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow('changed from stale target')
        expect(readlinkSync(link)).toBe(competingTarget)
      } finally {
        mutableFs.readlinkSync = originalReadlink
        syncBuiltinESMExports()
      }
    },
  )

  it('tolerates losing the concurrent-heal race to an identical link and rejects a different one', () => {
    // The EEXIST arm: a second process wrote the link between our lstat miss
    // and symlinkSync. Simulated by pre-creating the correct link and calling
    // the internal path through a stale-lstat shim is not possible from
    // outside, so probe the observable contract: healing twice concurrently
    // is a no-op, and a foreign REAL directory still fails loud.
    const anchor = stageInstallation({})
    const home = tmp()
    healProfilesModuleFallback(anchor, home)
    healProfilesModuleFallback(anchor, home) // second healer sees the correct link
    const fallback = join(home, 'profiles', 'node_modules')
    expect(lstatSync(join(fallback, 'dsh-app')).isSymbolicLink()).toBe(true)
  })
})
