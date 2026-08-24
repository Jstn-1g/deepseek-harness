# Agent Note: Unlink stale profile fallback links instead of rmSync

Status: implemented

English | [中文](2026-08-12-unlink-stale-profile-fallback-links.zh.md)

## Problem

`healProfilesModuleFallback` re-points `$DSH_HOME/profiles/node_modules` entries when an installation moves, and Windows hosts keep those entries as junctions. `ensureSymlink` deleted a stale entry with `rmSync(link)`, but Node treats a junction as a directory for removal: without `recursive`, `rmSync` throws `ERR_FS_EISDIR`, so every launch from a moved installation or a second worktree crashed before booting. The `replaces a wrong symlink` unit test reproduces that crash on Windows at the exact removal call. Concurrent launchers add a second failure family: another process can invalidate an observation between `lstatSync`, `readlinkSync`, `unlinkSync`, `symlinkSync`, and the old one-shot create verifier. POSIX hosts surface the reported read/delete losses as `ENOENT`; Windows can also expose an in-progress junction as an ordinary directory or return transient `EINVAL`, `EPERM`, and `EBUSY` while every process is healing toward the same target.

## Decision

`ensureSymlink` removes a stale link with `unlinkSync(link)`. `unlink` deletes the reparse point or symlink itself on every platform and never descends into the target, which preserves the function's fail-loud guarantee that a real directory is never deleted.

Each managed link now gets at most 16 attempts with a 1 ms synchronous wait only after a race-shaped observation. Inspect retries Windows sharing contention and confirms a transient non-symlink view across the same bound; read retries `ENOENT`/`EINVAL`/`EPERM`/`EBUSY`; unlink retries `ENOENT`/`EPERM`/`EBUSY`; create retries `EEXIST`, and retries `EPERM`/`EBUSY` only when a fresh inspection shows that the destination exists or is itself busy. Exhaustion rethrows the original filesystem error or the persistent real-entry error. Other filesystem failures remain immediate.

An attempt remembers its first stale target and whether create lost to an existing destination. A second read immediately before unlink narrows the stale-read window: an identical winner is success, while an already-observed different replacement fails loud instead of being deleted at that observation. Node exposes no compare-and-unlink primitive, so this is same-target convergence and best-effort conflicting-writer detection rather than a cross-installation lock. The [profile-plugin-bundles decision](../architecture/2026-08-05-profile-plugin-bundles.md) keeps owning the fallback's two-anchor resolution; this note owns the stale-link replacement primitive and its concurrent-heal behavior.

## Alternatives considered

**`rmSync(link, { recursive: true })`.** On Node 24 this deletes the junction without following its target, but `recursive` would silently delete a real directory that replaced the link between the `lstat` guard and the removal, weakening the fail-loud contract that motivates the guard.

**`rmdirSync(link)`.** Removes a junction on Windows as well, but it reads as directory removal for a link, and `unlinkSync` is the repository's existing junction-cleanup idiom.

**Delete and recreate every entry unconditionally.** Correct but churns unchanged links on every launch and widens the concurrent-heal race window.

**Lock the whole fallback directory.** This serializes every link but needs crash-safe lock ownership and stale-lock recovery before the launcher can boot. Bounded per-link convergence is sufficient because ordinary concurrent launchers from one installation all write the same deterministic targets.

## Consequences

Windows launches heal moved or second-checkout installations instead of crashing with `ERR_FS_EISDIR`; POSIX behavior is unchanged because `unlinkSync` also unlinks plain symlinks. Same-install concurrent launches converge when one process wins during inspect, read, unlink, create, or verification. Deterministic tests cover every accepted transient code, transient Windows non-symlink views, retry exhaustion, same-target winners, already-observed foreign targets, and immediate non-race failures. A 24-process run repairing 240 stale links completed without a failure across repeated Windows stress rounds; different installations racing toward different targets still fail when the conflict is observed.
