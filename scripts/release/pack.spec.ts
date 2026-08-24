import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { packedManifest, tarballFiles } from './tarball.ts'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const expectedPnpm = (JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as {
  packageManager: string
}).packageManager.replace(/^pnpm@/, '')
const roots: string[] = []

interface PnpmCommand {
  readonly command: string
  readonly prefix: readonly string[]
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Resolve pnpm without asking Node to execute a Windows command shim. */
function pnpmCommand(): PnpmCommand {
  const directories = new Set([
    dirname(process.execPath),
    ...(process.env.PATH ?? '').split(delimiter).filter(path => path !== ''),
  ])
  const candidates: PnpmCommand[] = process.platform === 'win32'
    ? [...directories].flatMap(directory => [
      { command: join(directory, 'pnpm.exe'), prefix: [] },
      { command: process.execPath, prefix: [join(directory, 'pnpm.cjs')] },
      { command: process.execPath, prefix: [join(directory, 'pnpm.js')] },
      { command: process.execPath, prefix: [join(directory, 'node_modules/pnpm/bin/pnpm.cjs')] },
      { command: process.execPath, prefix: [join(directory, 'node_modules/pnpm/bin/pnpm.js')] },
      { command: process.execPath, prefix: [join(directory, 'node_modules/corepack/dist/pnpm.js')] },
    ])
    : [{ command: 'pnpm', prefix: [] }]

  for (const candidate of candidates) {
    if (candidate.command !== process.execPath && candidate.command !== 'pnpm' && !existsSync(candidate.command)) continue
    if (candidate.prefix.length > 0 && !existsSync(candidate.prefix[0]!)) continue
    const result = spawnSync(candidate.command, [...candidate.prefix, '--version'], { encoding: 'utf8' })
    if (result.status === 0 && result.stdout.trim() === expectedPnpm) return candidate
  }
  throw new Error(`pack test requires repository pnpm ${expectedPnpm}`)
}

function runPnpm(args: readonly string[], cwd: string): void {
  const { command, prefix } = pnpmCommand()
  const result = spawnSync(command, [...prefix, ...args], { cwd, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`pnpm ${args.join(' ')} exited with ${String(result.status)}:\n${result.stdout}\n${result.stderr}`)
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

describe('release pack manifest', () => {
  it('separates DSH checkout navigation from published exports and preserves vendor source', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-release-pack-'))
    roots.push(root)
    const dsh = join(root, 'packages/probe')
    const sibling = join(root, 'packages/sibling')
    const vendor = join(root, 'vendor/cordis')
    const output = join(root, 'packed')
    for (const directory of [dsh, sibling, vendor, output]) mkdirSync(directory, { recursive: true })
    for (const directory of [dsh, sibling, vendor]) {
      mkdirSync(join(directory, 'lib'), { recursive: true })
      writeFileSync(join(directory, 'lib/index.js'), 'export const value = true\n')
    }
    mkdirSync(join(dsh, 'src'), { recursive: true })
    writeFileSync(join(dsh, 'src/index.ts'), 'export const source = true\n')
    mkdirSync(join(vendor, 'src'), { recursive: true })
    writeFileSync(join(vendor, 'src/index.ts'), 'export const source = true\n')

    copyFileSync(join(repositoryRoot, '.pnpmfile.mjs'), join(root, '.pnpmfile.mjs'))
    writeJson(join(root, 'package.json'), { private: true, packageManager: `pnpm@${expectedPnpm}` })
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'vendor/*'\n")
    writeJson(join(sibling, 'package.json'), {
      name: '@deepseek-ai/dsh-sibling',
      version: '2.3.4',
      type: 'module',
      files: ['lib'],
      exports: { '.': './lib/index.js' },
    })
    writeJson(join(dsh, 'package.json'), {
      name: '@deepseek-ai/dsh-probe',
      version: '1.2.3',
      type: 'module',
      files: ['lib'],
      exports: {
        '.': './lib/index.js',
        './src/*': './src/*',
        './package.json': './package.json',
      },
      dependencies: { '@deepseek-ai/dsh-sibling': 'workspace:^' },
    })
    writeJson(join(vendor, 'package.json'), {
      name: '@deepseek-ai/cordis',
      version: '4.0.1',
      type: 'module',
      files: ['lib', 'src'],
      exports: { '.': './lib/index.js', './src/*': './src/*' },
    })

    runPnpm(['install', '--offline', '--ignore-scripts'], root)
    runPnpm(['--dir', dsh, 'pack', '--pack-destination', output], root)
    runPnpm(['--dir', vendor, 'pack', '--pack-destination', output], root)

    const sourceManifest = JSON.parse(readFileSync(join(dsh, 'package.json'), 'utf8')) as Record<string, unknown>
    const dshTarball = join(output, 'deepseek-ai-dsh-probe-1.2.3.tgz')
    const vendorTarball = join(output, 'deepseek-ai-cordis-4.0.1.tgz')
    const publishedDsh = packedManifest(dshTarball)
    const publishedVendor = packedManifest(vendorTarball)

    expect(sourceManifest.exports).toHaveProperty('./src/*', './src/*')
    expect(publishedDsh.exports).toEqual({
      '.': './lib/index.js',
      './package.json': './package.json',
    })
    expect(publishedDsh.dependencies).toEqual({ '@deepseek-ai/dsh-sibling': '^2.3.4' })
    expect(tarballFiles(dshTarball)).not.toContain('package/src/index.ts')
    expect(publishedVendor.exports).toHaveProperty('./src/*', './src/*')
    expect(tarballFiles(vendorTarball)).toContain('package/src/index.ts')
  }, 30_000)
})
