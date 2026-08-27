#!/usr/bin/env node
/** Boot the real Loader tree and wait through its automatic goal round. */

import type { Context } from '@deepseek-ai/cordis'
import { boot, installFailLoud, loadEnv, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const NAME = 'goal-subagent-loader-driver'
const [configPath] = process.argv.slice(2)
if (configPath === undefined) throw new Error(`${NAME}: expected <config-path>`)

function textFrom(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'assistant/message'
    ? event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
    : [])
}

const uninstallFailLoud = installFailLoud(NAME)
let ctx: Context | undefined
try {
  loadEnv(NAME)
  ctx = await boot(NAME, resolveConfigPath(configPath, undefined))
  const roots = ctx.agents.roots()
  if (roots.length !== 1 || roots[0] === undefined) {
    throw new Error(`${NAME}: expected exactly one root agent, found ${roots.length}`)
  }
  const agent = roots[0]
  const terminal = Promise.withResolvers<undefined>()
  const timeout = setTimeout(() => {
    terminal.reject(new Error(`${NAME}: automatic goal round did not finish within 8s`))
  }, 8_000)
  ctx.on('session/event', (session, event) => {
    if (session !== agent.session || event.type !== 'assistant/message') return
    const outputs = textFrom([event])
    if (outputs.some(text => text === 'GOAL_REQUEST_AFTER_CHILD_DISPOSAL'
      || text === 'INVALID_GOAL_REQUEST_DURING_CHILD_LIFECYCLE')) terminal.resolve(undefined)
  })
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Start the delayed background child and keep the goal active.' }],
    source: { kind: 'user' },
  }))
  await terminal.promise.finally(() => {
    clearTimeout(timeout)
  })
  await agent.whenIdle()
  const events = [...agent.session.events]
  const goalRounds = events.flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'goal' && event.data.source.round > 0
    ? [event.data.source.round]
    : [])
  process.stdout.write(`${JSON.stringify({ outputs: textFrom(events), goalRounds })}\n`)
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx?.fiber.dispose()
  uninstallFailLoud()
}
