import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

interface PackingHooks {
  beforePacking: (manifest: Record<string, unknown>) => Record<string, unknown>
}

async function packingHooks(): Promise<PackingHooks> {
  const moduleUrl = pathToFileURL(`${process.cwd()}/.pnpmfile.mjs`).href
  const loaded = await import(moduleUrl) as { hooks: PackingHooks }
  return loaded.hooks
}

describe('pnpm publication manifest', () => {
  it('removes the workspace-only source export from Harness packages', async () => {
    const hooks = await packingHooks()
    const source = {
      name: '@deepseek-ai/dsh-tool-fs',
      exports: {
        '.': { default: './lib/index.js' },
        './src/*': './src/*',
        './package.json': './package.json',
      },
    }

    expect(hooks.beforePacking(source)).toEqual({
      name: '@deepseek-ai/dsh-tool-fs',
      exports: {
        '.': { default: './lib/index.js' },
        './package.json': './package.json',
      },
    })
    expect(source.exports).toHaveProperty('./src/*', './src/*')
  })

  it('preserves source exports for vendored packages that publish their source', async () => {
    const hooks = await packingHooks()
    const manifest = {
      name: '@deepseek-ai/cordis',
      exports: { '.': './lib/index.js', './src/*': './src/*' },
    }

    expect(hooks.beforePacking(manifest)).toBe(manifest)
  })

  it('preserves a Harness export that does not target the omitted source tree', async () => {
    const hooks = await packingHooks()
    const manifest = {
      name: '@deepseek-ai/dsh-probe',
      exports: { './src/*': './lib/source-navigation/*' },
    }

    expect(hooks.beforePacking(manifest)).toBe(manifest)
  })
})
