#!/usr/bin/env node
/** Snapshot-only Loader driver: stream one fixture turn as canonical JSONL. */

import type { Context } from '@deepseek-ai/cordis'
import { boot, installFailLoud, loadEnv, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Type-only: resolves the optional projection registry Context declaration.
import type {} from '@deepseek-ai/dsh-session-projection'

const NAME = 'headless-test-driver'
const [configPath, ...taskParts] = process.argv.slice(2)
if (configPath === undefined || taskParts.length === 0 || taskParts.every(part => part.trim() === '')) {
  throw new Error(`${NAME}: expected <config-path> <task...>`)
}

/** Read the two token projections and their internal checkpoint rows before a fixture turn. */
function tokenProjectionProbe(ctx: Context): Record<string, unknown> {
  const agents = ctx.agents.roots()
  const [agent] = agents
  if (agent === undefined || agents.length !== 1) {
    throw new Error(`${NAME}: projection probe requires exactly one top-level agent, found ${agents.length}`)
  }
  const snapshot = ctx.sessionProjections.snapshot(agent.session)
  const checkpoint = ctx.sessionProjections.checkpoint(agent.session)
  return {
    values: {
      contextBreakdown: snapshot.values.contextBreakdown,
      contextPressure: snapshot.values.contextPressure,
    },
    rows: {
      contextBreakdown: checkpoint.contextBreakdown,
      contextPressure: checkpoint.contextPressure,
    },
  }
}

const uninstallFailLoud = installFailLoud(NAME)
let ctx: Context | undefined
try {
  loadEnv(NAME)
  ctx = await boot(NAME, resolveConfigPath(configPath, undefined))
  const projectionProbe = process.env.DSH_SNAPSHOT_PROJECTIONS === '1'
    ? tokenProjectionProbe(ctx)
    : undefined
  const result = await runFixtureTurn(ctx, {
    task: taskParts.join(' '),
    onEvent: (sessionId: string, event: SessionEvent) => {
      process.stdout.write(`${JSON.stringify({ type: 'session_event', sessionId, event })}\n`)
    },
  })
  process.stdout.write(`${JSON.stringify({
    ...result,
    ...projectionProbe === undefined ? {} : { projections: projectionProbe },
  })}\n`)
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx?.fiber.dispose()
  uninstallFailLoud()
}
