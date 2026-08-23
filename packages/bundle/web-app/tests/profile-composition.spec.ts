import { fileURLToPath } from 'node:url'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { describe, expect, it } from 'vitest'

const basePatch = fileURLToPath(new URL('../../base/cordis.patch.yml', import.meta.url))
const webPatch = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

describe('dsh-web-app profile composition', () => {
  it('inherits the shared module HMR row from dsh-base', () => {
    const rows = composeEntries([
      loadOverlayPatches('dsh', basePatch),
      loadOverlayPatches('dsh', webPatch),
    ])

    expect(rows.find(row => row.id === 'hmr')).toEqual({
      id: 'hmr',
      name: '@deepseek-ai/cordis-plugin-hmr',
      config: { root: ['.'] },
    })
  })
})
