# Agent Note: non-negative token projections after legacy replacement drift

Status: implemented

English | [中文](2026-08-26-nonnegative-token-projections.zh.md)

## Problem

[S-AN-Shu's report in Discussion #4674](https://github.com/deepseek-ai/deepseek-harness/discussions/4674) showed a compaction leaving `contextBreakdown.messageTokens` negative. Its state and wire schemas require a non-negative integer, so the next projection read rejected the value and every later turn failed. [nokkies reproduced the direct fold](https://github.com/deepseek-ai/deepseek-harness/discussions/4674#discussioncomment-18167944) and identified the missing invariant: an O(1) accumulator does not own the priced node set, so it needs a lower bound when applying signed replacement deltas.

The valid mixed-era path starts with the [historical unpriced-replacement compatibility rule](2026-08-06-token-surface-unpriced-replace-compatibility.md). That rule holds the bounded total still when a pre-shadow-price replacement has no adjacent claim. A shrinking replacement therefore drifts high, but an expanding replacement drifts low. If a correctly metered later replacement prices that expanded node honestly and replaces it with a smaller message, the exact signed delta can exceed the undercounted accumulator. No contradictory current claim or partial checkpoint refold is required.

The shared fold also feeds `contextPressure.surfaceTokens`. Its wire view already clamps the derived `projectedTokens`, but a negative internal accumulator fails state-schema validation before that view can make the public value safe. Projection checkpoints persist the internal state, so a row written by the unguarded logic can survive a restart and keep the session unreadable.

## Decision

Both projection consumers clamp their accumulated surface total after applying the shared signed delta. `contextBreakdown.messageTokens` and `contextPressure.surfaceTokens` therefore remain non-negative when an honestly priced replacement follows historical low drift and subtracts more than the bounded accumulator carries. `foldSurfaceProjection` continues to return the producer's exact signed delta and continues to reject an adjacent claim for a different range; the lower bound belongs to each accumulator, not to the shared claim protocol.

`contextBreakdown.stateVersion` advances from 2 to 3 and `contextPressure.stateVersion` advances from 4 to 5. A missing or version-mismatched row uses the registry's restore floor at seq 0, so the authoritative session log refolds under the corrected reducer instead of reusing a cached negative value. The migration does not rely on a partial checkpoint refold.

## Alternatives considered

**Relax the state and wire schemas to accept negative totals.** This would avoid the Zod rejection but make a physically impossible figure part of the client vocabulary and preserve poisoned checkpoint rows.

**Clamp only the wire view.** `contextPressure.projectedTokens` already did this, yet the internal negative value still failed checkpoint validation. `contextBreakdown` also exposes the accumulator directly, so a view-only guard does not repair both paths.

**Persist the full priced surface.** Exact subtraction would prevent accumulator drift, but it would grow every projection checkpoint by one node per model-visible message. The shadow-price protocol deliberately keeps these projection states O(1).

## Consequences

A continuously folded, fully metered log is unchanged and still agrees with the positional measurement service. Historical unpriced replacements may drift high when they shrink the surface or low when they expand it. When a later exact claim exceeds the low bounded accumulator, the projections choose a conservative underestimate of zero over an invalid negative value: `contextPressure` re-anchors on the next provider usage sample, while `contextBreakdown` resumes accumulating from zero. The session stays readable and can continue running.

Existing checkpoints for both units refold once because of the version bumps. No wire fields or session events change, so clients and recorded transcripts need no migration.

## Testing

The token-meter projection suites fold a small append, a historically compatible unpriced replacement that expands the surface, an honestly priced adjacent claim for that expanded node, and a small matching replacement. They assert that the unpriced step leaves the bounded projection below the positional price before the exact claim drives the unclamped reducers negative. The regressions then require the state schemas to accept zeroed internal totals and both resulting wire views to parse. Checkpoint tests pin versions 3 and 5 and prove rows from versions 2 and 4 are omitted from the zero-I/O view so restore refolds from seq 0 under the corrected reducers.

The headless example owns the assembled regression. Its keyless `token-projection-recovery` scenario persists the same valid mixed-era sequence, using the token-meter service itself to price the current adjacent claim. It resumes the session, snapshots the real `contextBreakdown` and `contextPressure` values plus their checkpoint rows before the next turn, and then continues that same session through the replay adapter. Without the accumulator guards the driver exits on the negative `messageTokens` schema error; with them both internal totals are zero, the rows carry versions 3 and 5, and the next turn completes with `TOKEN PROJECTIONS RECOVERED`.
