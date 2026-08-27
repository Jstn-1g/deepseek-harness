import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  fileURLToPath(new URL('../src/client/QuestionComposer.module.css', import.meta.url)),
  'utf8',
)

/** Return the declarations of one top-level class rule. */
function block(selector: string): string {
  const match = new RegExp(`^\\${selector} \\{([^}]*)\\}`, 'm').exec(css)
  if (match === null) throw new Error(`QuestionComposer.module.css has no \`${selector}\` rule`)
  return match[1] ?? ''
}

describe('QuestionComposer layout styles', () => {
  it('bounds and scrolls a long heading without taking the option scroll seat', () => {
    const card = block('.card')
    const heading = block('.headingBlock')
    expect(card).toContain('max-height: min(60vh, 520px)')
    expect(heading).toContain('max-height: min(calc(30vh - 20px), 240px)')
    expect(heading).toContain('overflow-y: auto')
    expect(heading).toContain('overscroll-behavior: contain')
  })

  it('wraps an unbroken question instead of painting across the header controls', () => {
    expect(block('.title')).toContain('overflow-wrap: anywhere')
  })
})
