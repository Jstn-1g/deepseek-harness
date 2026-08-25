# Agent Note: Stateful MCP session expiry retires one client generation

Status: implemented

English | [中文](2026-08-24-mcp-expired-session-recovery.zh.md)

## Problem

The [MCP reconnect supervisor](../feature/2026-08-06-mcp-client-auto-reconnect.md) originally used transport close as its only health signal. A stateful Streamable HTTP server can forget or expire a session while the SDK client and transport remain open. Every later `tools/call` then fails with HTTP 404 or a legacy `McpError(-32001, "Unknown or expired MCP session")`, but no close event reaches the supervisor, so the same stale tool definitions remain callable indefinitely. Discussion #3489 supplied a repeated real-world failure trace.

The SDK also assigns `-32001` to ordinary request timeouts. Session recovery therefore cannot classify by numeric code alone, and it cannot safely replay the failed tool because MCP tool annotations do not establish a general write-idempotence boundary.

## Decision

`tools.ts` observes only a rejection from its exact uncached `tools/call` request. For Streamable HTTP generations, HTTP 404 is accepted only while the exact SDK client transport still exposes the `sessionId` it attached to the failed request; this is the protocol condition that requires a new Initialize request. An SDK `McpError` whose code and complete diagnostic exactly identify an unknown or expired session is the narrow legacy signal. Stateless 404s, ordinary `-32001` timeouts, authentication and other HTTP errors, generic lookalike errors, resolved MCP `isError` results, and stdio calls remain ordinary tool failures. The executor rethrows the original object and never retries or replays the call.

The first invalidation signal clears current ownership and withdraws the known-invalid generation's tools synchronously. Concurrent failures and late failures from old definitions then fail the generation fence and cannot schedule another replacement or retire a recovered client. Tool discovery is fenced both before its registry swap and after its asynchronous return, so a `tools/list` already in flight cannot republish a stale generation.

Retirement closes the exact old client and waits for its transport close signal through the existing five-second barrier. A missing close signal fails closed instead of overlapping sessions. The stability window is sampled at synchronous invalidation time, not after close latency, so a slow close cannot launder a repeatedly expiring session's attempt budget. Positive closure enters the existing bounded reconnect budget, backoff, fresh `Client` construction, Initialize, and complete `tools/list` synchronization. With automatic reconnect disabled, known-invalid tools remain withdrawn and the log names manual reload or Host restart as the recovery path. Ordinary transport-close behavior is unchanged: it normally retains the last good definitions during a transient outage, while a close racing an in-progress registry swap fails closed and withdraws stale definitions.

Disposal owns any in-flight retirement: it cancels an armed reconnect timer, awaits connection and retirement work plus the serialized tool-sync queue, then withdraws the final owned definitions. Each generation, including definitions created by a list-change notification, captures only its own current-generation predicate and invalidation hook.

## Alternatives considered

**Replay the triggering tool call after reconnect.** Rejected because a server may have performed a write before losing the response, and MCP annotations do not prove arbitrary tool calls idempotent. Recovery is deliberately for later explicit calls.

**Treat every Streamable HTTP request failure or stateless 404 as a dead session.** Rejected because authentication failures, request timeouts, server application errors, and the SDK's SSE recovery do not prove session loss. HTTP 404 is a lifecycle signal only when the failed client transport still carries an MCP session ID; otherwise the bridge requires the narrow legacy fingerprint observed in the report.

**Match every `McpError` with code `-32001`.** Rejected because the installed MCP SDK uses that code for `RequestTimeout`; doing so would turn ordinary slow calls into destructive connection churn.

**Keep known-invalid tools registered until rediscovery.** Rejected because those definitions are proven incapable of serving a call and, with reconnect disabled or close-barrier failure, would otherwise remain a permanent repeated-error surface.

## Testing

Unit tests use the real SDK error classes and a mocked multi-generation client. They prove exact error identity and one wire call, owner-hook containment, stateful-HTTP and legacy positive classification, stateless-HTTP/timeout/wrong-code/generic/result-level negative cases, one replacement for concurrent failures, no stale-generation teardown, immediate tool withdrawal, in-flight discovery fencing, fresh-generation execution, reconnect-disabled behavior, close-timeout failure, observation-time attempt accounting despite delayed close, and stdio isolation.

The keyless E2E fixture runs a real stateful `StreamableHTTPServerTransport`. Session 1 serves a tool and is then removed server-side without a close notification; the next POST receives a real HTTP 404. The trigger call fails without replay, session 2 initializes with a distinct ID, complete discovery replaces `probe_v1` with `probe_v2`, and only a later explicit call reaches the second handler. A keyless assembled snapshot runs the real Loader/ACP composition against one local model-and-MCP server: a warm-up waits for discovery, the first model-visible request advertises the MCP tool, one session-bearing call receives the stateful 404, and the next request plus its logged header omit that tool. It also pins the exact surfaced error and proves the failed call was not replayed.

## Consequences

- A silently expired stateful HTTP session recovers through the same bounded lifecycle machinery as other connection loss instead of failing every later call forever.
- Known-invalid tool schemas disappear during recovery, so requests emitted in that gap have a different model-visible tool prefix; recovered unchanged schemas return under the same deterministic public names.
- The supervisor adds a second, narrowly proven health signal without becoming a general HTTP retry layer.
- The failed call remains visible to the model or caller, which may choose whether a later retry is semantically safe.
