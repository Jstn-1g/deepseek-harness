# Agent Note: Retry transient Windows file-replacement locks

Status: implemented

English | [中文](2026-08-17-windows-replacefile-transient-lock-retry.zh.md)

## Problem

`ReplaceFileW` must open the destination and replacement with delete and metadata access. Antivirus scanners, indexers, and other readers can briefly hold either file without compatible sharing, producing `ERROR_SHARING_VIOLATION` (32), or with an outstanding byte-range lock, producing `ERROR_LOCK_VIOLATION` (33). A single attempt turns momentary contention into a failed `writeText` or `editText` operation even though an immediate retry can succeed.

## Decision

`dsh-fs-local` retries only Win32 errors 32 and 33 after 25, 50, and 100 milliseconds. The initial call plus three retries have a configured backoff budget of 175 milliseconds; actual timer delays can be longer under event-loop load. `replaceFileWin32` captures `GetLastError` immediately after each failed native call; the helper reports a non-retryable error after the first attempt, and an exhausted sharing or lock conflict reports Node-style `EBUSY` while retaining the original Win32 code. The caller's abort signal owns each delay, so cancellation during backoff stops before another native publication attempt.

Publication continues to use `ReplaceFileW`, preserving the access-control and replacement-metadata behavior owned by the [Windows DACL preservation decision](2026-07-19-windows-atomic-write-dacl-preservation.md). The retry does not fall back to a weaker rename operation.

## Testing

Host-independent binding tests drive exact mocked Koffi results for sharing violation, lock violation, eventual success, exhaustion, immediate non-retryable failure, and cancellation during backoff. Existing native Windows coverage continues to verify that successful replacement preserves the target access policy.

[Acidmoon reported repeated Win32 32 failures and the retry-on-immediate-repeat behavior in Discussion #425](https://github.com/deepseek-ai/deepseek-harness/discussions/425); [liuyib independently confirmed recurring failures](https://github.com/deepseek-ai/deepseek-harness/discussions/425#discussioncomment-18170066). Microsoft defines [errors 32 and 33 as sharing and byte-range lock conflicts](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-) and documents the access and metadata semantics of [`ReplaceFileW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew).

## Alternatives considered

**Fall back to `rename` or `MoveFileExW`.** Rejected because bypassing `ReplaceFileW` gives up preservation of replacement metadata and can weaken the DACL behavior that the atomic-write path explicitly owns.

**Retry every `ReplaceFileW` failure.** Rejected because missing paths, access denial, invalid parameters, and storage errors are not transient sharing conflicts; delaying them hides useful failures without increasing reliability. `ReplaceFileW` result codes 1175–1177 can also leave filenames or inherited metadata partially changed, so repeating the call could operate on different inputs.

**Expose a retry configuration.** Rejected because the bounded schedule is an implementation-level response to a documented Windows timing condition, and no deployment evidence requires a public tuning surface.

**Retry indefinitely.** Rejected because a persistent external lock must remain observable and must not hang a model-facing file operation.

## Consequences

Windows replacement tolerates short scanner and indexer lock windows without changing successful publication semantics. Persistent conflicts schedule 175 milliseconds of backoff before returning `EBUSY`; event-loop delay can increase wall-clock time. Every other failure retains its original timing. The focused tests cannot reproduce a real antivirus race, so native platform and reporter confirmation remain the operational evidence for the trigger.
