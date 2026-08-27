import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const binScript = fileURLToPath(new URL('./fixtures/loader-composition-driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/loader-composition/cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

describe('goal/subagent scheduling through a real Loader app process', () => {
  it('admits the automatic round only after the owned subagent Job finishes disposal', async () => {
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'goal-subagent-lifecycle',
      tempDirPrefix: 'goal-subagent-lifecycle-',
      binScript,
      libBinScript: binScript,
      configPath,
      tsconfigPath,
    })

    expect(stderr).toBe('')
    const result = JSON.parse(stdout.trim()) as { outputs: string[]; goalRounds: number[] }
    expect(result.outputs).toContain('PARENT_IDLE_WITH_CHILD_ACTIVE')
    expect(result.outputs).toContain('GOAL_REQUEST_AFTER_CHILD_DISPOSAL')
    expect(result.outputs).not.toContain('INVALID_GOAL_REQUEST_DURING_CHILD_LIFECYCLE')
    expect(result.goalRounds).toEqual([1])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
