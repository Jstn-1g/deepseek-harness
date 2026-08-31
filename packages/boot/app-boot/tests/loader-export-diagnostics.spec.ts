import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { describe, expect, it } from 'vitest'

describe('Loader export diagnostics', () => {
  it('warns when default unwrapping discards sibling plugin metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-loader-exports-'))
    writeFileSync(join(dir, 'mixed.mjs'), [
      'export const name = "fixture-name"',
      'export const Config = {',
      '  "~standard": { version: 1, vendor: "fixture", validate: value => ({ value }) },',
      '}',
      'export const inject = []',
      'export default function apply() {}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'namespace.mjs'), [
      'export const inject = []',
      'export function apply() {}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'class.mjs'), [
      'export default class Plugin {',
      '  static inject = []',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'two-stage.mjs'), [
      'export const inject = []',
      'function apply() {}',
      'apply.inject = []',
      'export default { __esModule: true, default: apply }',
      '',
    ].join('\n'))

    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(dir).href + '/'
    await ctx.plugin(Loader)
    const warnings: unknown[][] = []
    ctx.logger.exporter({
      levels: { default: 2 },
      export(message) {
        if (message.type === 'warn' && message.name === 'loader') warnings.push(message.args)
      },
    })
    try {
      const mixedId = await ctx.loader.create({ name: './mixed.mjs' })
      await ctx.loader.create({ name: './namespace.mjs' })
      await ctx.loader.create({ name: './class.mjs' })
      await ctx.loader.create({ name: './two-stage.mjs' })
      await ctx.loader.await()

      const callback: unknown = ctx.loader.resolve(mixedId)?.fiber?.runtime?.callback
      if (typeof callback !== 'function') throw new Error('mixed export did not load its default function')
      expect(callback.name).toBe('apply')
      expect(Reflect.has(callback, 'Config')).toBe(false)
      expect(Reflect.has(callback, 'inject')).toBe(false)
      expect(warnings).toEqual([[
        'plugin module %C default export discards Cordis metadata: %s; use named plugin exports or attach the metadata to the default export',
        './mixed.mjs',
        'name, Config, inject',
      ]])
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
