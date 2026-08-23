# Agent Note: Shared HMR waits for lifecycle quiescence

Status: implemented

English | [中文](2026-08-23-shared-hmr-lifecycle-quiescence.zh.md)

## Problem

The Web bundle disabled the shared Cordis HMR row because its module-reload lifecycle had no direct proof. The underlying concern was real: vendored HMR removed an old plugin runtime from the registry, but disposal continued asynchronously while HMR mounted the replacement immediately. An old fiber with a delayed effect disposer could therefore retain a service or registry identity at the same time as the new generation. HMR also logged success and emitted `hmr/reload` immediately after mounting; an asynchronous replacement startup failure arrived too late for its rollback path and could leave no working generation behind.

Reloading affected plugins one at a time would not close the boundary. Two interdependent plugins could still cross generations while the first replacement ran beside the second plugin's old fiber.

Debouncing did not serialize its asynchronous callback. If another edit arrived while teardown was blocked, a second module-reload transaction raced the first transaction's shared stash, accepted and declined sets, and module caches. The newer transaction could publish an empty success event while its target runtime was absent; the older transaction could then clear the newer stash and activate an intermediate on-disk generation, losing the latest edit.

## Decision

Module edits enter one single-flight reload scheduler after their debounce window. Each iteration atomically takes the current stashed-file set and gives dependency acceptance and decline analysis transaction-local state. An edit observed while a transaction is active remains in the next stash and marks the scheduler dirty only when its own debounce callback fires; after the current transaction settles, one later iteration reads the newest queued files from disk. Files whose module-cache slots are temporarily removed stay classified as belonging to the active transaction, and the running task is tracked so service disposal cancels pending debounce work and waits for active reload work to settle.

Within each scheduler iteration, vendored module HMR treats every affected runtime as one lifecycle batch. It still imports all candidate entry modules before disturbing the live tree. It then captures every old runtime fiber, removes every affected runtime from the registry, and waits for each captured fiber's lifecycle work to reach quiescence before mounting any replacement. The registry deletion owns the public single-shot disposer call; the join follows `fiber.inertia` rather than `fiber.await()`, because a generation being retired may carry an earlier startup error that is unrelated to whether its teardown finished.

After the old batch is quiescent, HMR mounts all replacements and awaits every new fiber's activation. Only a fully activated, non-empty replacement batch is logged as reloaded and followed by `hmr/reload`. If any replacement fails, HMR removes and drains every attempted replacement runtime while its candidate modules are still installed, restores the old module caches unconditionally, remounts every original runtime, and awaits the restoration. A cleanup failure still restores the caches but does not remount originals across an unproven lifecycle boundary. Failed attempts and batches that activate no runtime emit no success event.

The Web bundle now inherits the active `hmr` row from `dsh-base`, scoped to the profile module root `.`. The headless bundle keeps that row disabled. A custom composition without an HMR service still receives the launcher's existing watch-only fallback for its profile and home patch files.

This boundary relies on plugin resources being Cordis effects. It prevents two owned generations from overlapping; it cannot roll back external side effects that a plugin deliberately leaves outside its fiber lifecycle.

## Alternatives considered

**Re-enable Web HMR without changing the reload transaction.** Rejected because a regression test reproduced the replacement mounting while the old generation's asynchronous disposer was blocked.

**Dispose, remount, and await one plugin at a time.** Rejected because affected plugins can depend on one another. Batch retirement and batch activation keep every participant on the same side of the generation boundary.

**Let debounced asynchronous callbacks overlap and reconcile their shared sets afterward.** Rejected because cache removal and runtime retirement are transactional boundaries, not commutative set updates. A single-flight scheduler preserves the order in which a generation becomes active while coalescing edits that arrive during that work into the next disk read.

**Call the captured fiber's public disposer or await method after registry deletion.** Rejected as the join primitive. Registry deletion already claims the public disposer, whose repeated-call behavior is intentionally single-shot, while `fiber.await()` may rethrow a pre-existing startup error. Waiting for the captured lifecycle inertia observes teardown without changing its ownership or confusing an old error with disposal failure.

**Restart the whole process for every module edit.** Rejected as the only behavior because Cordis effects already provide the ownership boundary needed for profile-local plugin replacement. Package installation, framework-level dependency changes, and resources outside that boundary retain their existing restart requirements.

## Consequences

- A module reload waits for asynchronous teardown and startup, so a slow disposer or replacement delays the success event instead of overlapping generations.
- Edits that arrive during a reload are coalesced behind it and applied from the newest queued disk state; they are not consumed early or erased by the older transaction.
- Rollback is compensating rather than externally atomic: the old generation is stopped and started again, so plugins must keep durable or irreversible state outside reload-sensitive effects deliberately.
- Web watches loader-managed modules under its profile root. `node_modules` remains excluded, and browser client-plugin HMR remains a separate chain that needs `pnpm run dev:web` to rebuild bundles.
- Failed replacement activation keeps the previous generation available and produces failure logs without a misleading `hmr/reload` event.

## Testing

`packages/boot/app-boot/tests/hmr-module-lifecycle.spec.ts` uses real Loader, Timer, and HMR services with temporary ESM plugin generations. One case blocks an old async disposer, proves the new generation and success event both wait, then holds replacement activation and proves the event waits again; it also asserts one owner identity and no stale service at the handoff. A second case lets the replacement own a service and registry identity before startup fails, blocks its async cleanup, and proves restoration waits until that cleanup finishes, with no overlap and no success event. A third real-watcher case writes generation two, blocks generation one's teardown, then writes generation three; it proves no event occurs before quiescence, both non-empty success events carry runtimes after activation, generations mount in order without overlap, and generation three is the final active service.

`packages/bundle/web-app/tests/profile-composition.spec.ts` composes the real base and Web patch layers through the production patch algorithm and pins the inherited active HMR row and its `root: ['.']` configuration. The lifecycle tests fail on the previous HMR implementation because generation two mounts while generation one's disposer is blocked and a later watcher edit is lost to a concurrent reload; the composition test fails with the previous Web override because the effective row carries `disabled: true`.
