# Agent Note: Preserve streamed tool-call identity

Status: implemented

English | [中文](2026-08-24-streamed-tool-call-identity.zh.md)

## Problem

Some OpenAI-compatible streams repeat a tool call's `id` or function name as an empty string, null, or a non-string placeholder after sending a usable value. The direct DeepSeek translator accepted every non-undefined continuation as authoritative, so a later placeholder could erase established identity. A stream that never supplied an id also closed with `id: ''`. Because the translator emits an authoritative `block-end`, the shared assembler's delta fallback could not repair that final block. The empty id then propagated through the assistant tool call, `tool/call`, and `tool/result`; strict session validation correctly rejected the persisted event log on reload.

An index-only fallback is insufficient. Separate responses reuse block indices, while client conversation and trajectory projections correlate tool lifecycles by call id across the session. It can also collide with a legitimate sibling id such as `call-0`. Either case makes two calls share one identity and can attach a result to the wrong call or fail after a tool has already run.

## Decision

The direct DeepSeek translator records only non-empty runtime strings for tool-call ids and function names. Each translation stream owns a fresh UUID namespace; a call with no usable provider id gets `call_<32 hex>_<block index>`. Deltas use that provisional value, and a later usable provider id replaces it. At `[DONE]`, the translator reserves every non-empty provider id before finalizing missing ids and probes `_1`, `_2`, and so on when a synthesized base collides. Duplicate non-empty provider ids among retained calls are rejected as `MALFORMED_RESPONSE` before any authoritative block is emitted rather than being rewritten, and the loop offers that failure to its normal request-error recovery boundary. A `max-tokens` response drops potentially truncated calls before identity validation so they cannot poison safe text; a terminal provider error likewise preserves its original failure instead of being replaced by duplicate-id validation for calls that cannot dispatch.

For delta-only adapters, `BlockAssembler` ignores empty id and name deltas, reserves all non-empty sibling ids, and synthesizes collision-probed ids for missing calls in block order. Direct consumers that supply no namespace get a lazily created UUID. The agent loop instead supplies `modelStepCallIdNamespace(turn, step)`, which encodes the durable 1-based coordinates as a fixed-width 32-hex value; token-meter uses the same helper when it reassembles cited chunks. Keyless replay can therefore feed the persisted raw empty-id deltas into a fresh loop and reproduce the exact live id. Duplicate sibling ids among retained calls are routed as `MALFORMED_RESPONSE` before dispatch, including the loop's normal request-error retry boundary. Explicit `block-end` content remains authoritative and is never rewritten, preserving agreement between the logged stream and the assembled message.

The translator does not invent a function name; a call that never receives one follows the existing paired `UNKNOWN_TOOL` result path with its valid id. Session validation remains strict, so existing damaged logs still require explicit offline repair rather than silent read-time mutation.

## Evidence and attribution

The durable corruption chain is demonstrated by [wujason759 in Discussion #2169](https://github.com/deepseek-ai/deepseek-harness/discussions/2169) and independently by [zhangsheng377 in Discussion #4385](https://github.com/deepseek-ai/deepseek-harness/discussions/4385). The design credits [guzhou0102's shared-assembler proposal in #2855](https://github.com/deepseek-ai/deepseek-harness/discussions/2855), [Zn-Dk's source-side fallback in #4365](https://github.com/deepseek-ai/deepseek-harness/discussions/4365), [lanjie8's empty-string adapter guard and regression](https://github.com/lanjie8/deepseek-harness/commit/1e635edf25baf1f5728699af1b5b34f10d3ac26a), [zoahdev's earlier explicit-null handling](https://github.com/zoahdev/deepseek-harness/commit/6ccaab67a6645a7c9d8e4c76409fa13c810ef62f), and [udsy19's real-adapter fixtures and authoritative-block analysis](https://github.com/udsy19/dsh-toolcall-stream-repair/commit/e89f4a443050ec34935ae244d2f64ac3d00aba34). This implementation combines those layers without claiming original discovery or code co-authorship.

## Testing

Translator regressions cover valid identity followed by empty and null continuations, all-missing and parallel ids, a synthesized/provider collision, duplicate provider ids, max-token pruning that preserves safe text, and preservation of a terminal provider error. Shared-assembler tests cover the random default, same-raw-chunk deterministic reassembly, namespace coordinate validation, empty continuations, stable repeated assembly, collision probing, duplicate rejection, and max-token duplicate-call pruning. Agent-loop regressions run two consecutive missing-id and missing-name responses, verify distinct paired `UNKNOWN_TOOL` results, reconstruct the same id from the same raw step chunks in a fresh session, preserve `MALFORMED_RESPONSE` through request-error, and exercise retry. Token-meter proves cited missing-id chunks use that same namespace without invoking randomness; a client-runtime regression projects consecutive synthesized ids into two distinct lifecycle contexts. The session suite retains an empty-id negative control. A keyless ACP composition test drives one preserved id and two all-missing ids through the real DeepSeek adapter, provider passback, durable history, and reload.

## Alternatives considered

**Tolerate or repair empty ids while loading a session.** Rejected because read-time synthesis cannot safely reconstruct one identity across the assistant call, `tool/call`, and `tool/result`, and could attach a result to the wrong call. The persistence boundary stays strict.

**Rewrite every authoritative `block-end` in the shared assembler.** Rejected because the logged adapter output would then disagree with the durable assembled message. Adapters that emit authoritative blocks own their validity; the shared fallback serves delta-only streams.

**Reject the whole response when id or name is absent.** Rejected because an absent id has a safe correlation fallback, while an absent name already produces a controlled `UNKNOWN_TOOL` result. Discarding the response would add a broader retry and failure-policy change without improving durability. Duplicate non-empty provider ids on retained calls are different: their claimed identity is ambiguous, so the response is rejected before dispatch; calls already made unusable by `max-tokens` are dropped instead.

**Use only `call-{block index}`.** Rejected because block indices restart on every response and a provider may legitimately emit the same string. Session-wide client projections require different tool lifecycles to keep different ids.

**Use a fresh UUID in every shared assembler.** Retained as the safe default for direct consumers, but rejected for persisted agent chunks: their raw delta still contains the missing id, so keyless replay and token-meter would mint a different UUID while reassembling it. The durable turn/step pair is bounded, stable across live and replay sessions, and sufficient because at most one successful assistant response is retained for one step. A retry ordinal is deliberately excluded because a failed attempt need not leave a reconstructible terminal chunk.

**Derive the stable namespace from the session or trailing message id.** Rejected because those values are caller-controlled, potentially unbounded, and a keyless replay session intentionally has a different live session id. The 1-based turn/step coordinates are already durable in every cited `assistant/chunk` and its `assistant/message`.

## Consequences

New malformed DeepSeek streams no longer persist an empty tool-call id, and later empty placeholders cannot erase valid identity. DeepSeek-native synthesis remains UUID-scoped per stream; shared delta-only agent synthesis is deterministic per retained turn/step, so consecutive steps differ while replay and token-meter reproduce the same id. These namespaces are session-scoped correlation, not a global registry of provider ids. Sibling provider collisions are resolved before the authoritative block, and duplicate retained provider identities fail before dispatch; truncated calls are dropped without losing safe text. A rare provisional delta collision may therefore close with a different final id, which is valid because block index correlates the stream and `block-end` is authoritative. Missing names use the existing tool-result path without poisoning reload. Existing broken session logs are deliberately unchanged and still need the separate offline repair workflow.
