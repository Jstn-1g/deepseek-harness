# Agent Note: JSONL corrupt-header isolation

Status: implemented

English | [中文](2026-08-27-jsonl-corrupt-header-isolation.zh.md)

## Problem

JSONL catalog discovery reads only each artifact's header, but one structurally invalid Zstandard header frame rejected the complete listing. A manually recompressed artifact whose first frame contains the header and event body therefore prevented unrelated Sessions from reaching workspace and subagent consumers. Empty, incomplete, and non-header artifacts were silently omitted, which created the opposite risk: a root containing only damaged configured artifacts appeared empty.

A committed sequence overlap is a different defect. Two records may carry the same sequence number and different payloads, so sequence position alone cannot establish which event or suffix is authoritative. Catalog availability must not become an implicit repair policy.

## Decision

The JSONL backend classifies only proven header-format failures during catalog discovery: a missing complete header record, a first record that is not a well-formed Session header, invalid Zstandard framing, a failed header-frame validation, or a first frame that is not exactly one header line. It warns once per configured artifact path and excludes that directory only when at least one unrelated valid configured artifact remains catalogable.

A root with configured artifacts but no valid header rejects instead of appearing empty. A valid header whose encoded id also names an excluded directory in another project rejects as ambiguous, including filesystem case aliases. Opposite encodings, legacy layouts, storage-identity failures, duplicate valid ids, cancellation, permission errors, and other filesystem failures retain their existing fail-closed behavior. Targeted reads always retain their full validation and reject an excluded artifact.

The committed-log scanner identifies a backward sequence value as a non-monotonic overlap and states that automatic history selection is unsafe. It does not deduplicate, truncate, reframe, or replace the artifact. A recovery operator or tool must preserve the original evidence, stop writers, establish one authoritative history independently, write a staged artifact using the configured physical format, and verify a cold load before replacement.

## Alternatives considered

**Reject the whole catalog for every malformed header.** Rejected because one format-local failure denies access to unrelated Sessions even though discovery does not need the damaged event body.

**Skip every malformed artifact and allow an empty result.** Rejected because an existing non-empty root could look like a fresh store. A user or automation could then continue without seeing that every stored Session requires intervention.

**Catch every discovery error.** Rejected because encoding mismatch, unsupported layout, identity ambiguity, cancellation, permission denial, and I/O faults are not evidence that one Session can be safely isolated. Swallowing them could hide a wrong root or an unavailable store.

**Automatically keep the first same-sequence event or rebuild a one-frame artifact.** Rejected because a repeated sequence may contain divergent Session content, and a readable plaintext stream does not prove which history is authoritative. Physical reframing also requires writer quiescence, reversible staging, and a cold-load check that startup discovery cannot provide.

## Consequences

One malformed header artifact no longer blocks healthy Session listing or snapshots, and its warning names the path, the fixed failure class, and the reversible first action. The malformed Session remains unavailable by id, while a root-wide or identity-level uncertainty remains visible as an error.

Catalog discovery still does not inspect event bodies, so a valid header followed by a committed sequence defect remains listed and fails only on targeted load. This preserves metadata-only scaling and avoids turning startup into an unbounded health scan. Unit coverage pins raw and Zstandard isolation, one-frame recompression, all-invalid refusal, valid/corrupt id collision, targeted-read refusal, warning deduplication, and backward-overlap versus forward-gap diagnostics.
