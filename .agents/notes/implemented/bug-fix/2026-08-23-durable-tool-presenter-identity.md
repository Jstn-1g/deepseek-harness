# Agent Note: Durable tool-presenter identity

Status: implemented

English | [中文](2026-08-23-durable-tool-presenter-identity.zh.md)

## Problem

Tool presentation was attached only to a `ToolDefinition` and replay resolved that definition by the logged tool name plus the scope available at read time. That is not a durable identity. An agent-scoped tool can shadow a standing preset tool with the same name while it runs; after the agent scope is disposed, a cold history read sees the standing tool instead. The same `tool/call` can therefore render through one presenter live and a different same-named presenter cold. The result is worse than generic fallback because the UI confidently describes work using the wrong tool's semantics.

Moving the scoped definition or its callbacks into a cache would also be wrong: a cold session has no live agent scope to own them, plugin teardown and HMR still need explicit lifecycle, and a callback typed only by a compile-time cast can receive older logged arguments that no longer satisfy its assumptions.

## Decision

`dsh-tools` adds an opt-in durable presentation path:

- `ToolPresenterId` is a branded owner-chosen string. `ToolPresenter` contains only pure `presentCall` / `presentResult` replay callbacks.
- `ctx.tools.registerPresenter(id, presenter)` owns one process-global presenter table independent of tool-name scope layers. Registration from a scoped context fails, duplicate ids fail, and the calling fiber owns an exact disposer. Insert and disposal both emit `tools/change`, so replay consumers invalidate through the registry's existing change signal.
- `defineToolPresenter(parameters, presenter)` compiles the same parameter schema vocabulary as `defineTool`, infers the callback argument type, and softly validates every replay argument. A violation returns `undefined` without invoking the typed callback.
- `ToolDefinition.presenterId` opts a definition into durable identity. It is mutually exclusive with inline presentation callbacks, and registration fails unless the referenced presenter already exists. Presenter registration therefore belongs to the unscoped host-plane plugin; scoped definitions only reference it.
- The agent loop writes the selected id as an unbranded string inside the existing `tool/call` data object. `tool/result` remains unchanged because its `callId` already pairs it with the call.
- The loop first asks the symbol-keyed runtime scheduler to synchronously capture the exact visible `ToolDefinition` object and its presenter identity, then appends `tool/call`, then returns that opaque start to ordered preparation. A synchronous session observer, awaited pre-policy hook, or around/post hook may dispose or replace the name, but dispatch and every definition-dependent result normalization require the captured object to remain the current resolution. A same-named replacement never executes or supplies `output.render` / `presentationMeta` under the earlier id; the call fails as `UNKNOWN_TOOL` instead. The original definition's `finalizeContent` remains snapshotted before argument materialization and may shape that failure, preserving its existing last-mile error contract.
- ApiProxy resolves a keyed event only by its exact process-global id. An unknown keyed id produces generic fallback and never tries a same-named current definition. An older unkeyed event retains the previous scope/name behavior; if the current definition is keyed, that legacy lookup delegates to its registered presenter.

The path is opt-in. Existing inline presenters and old logs remain unkeyed, while plugins that can be shadowed or unloaded can choose stable replay semantics without making the render-intent union itself durable data. A stable id versions the presenter's argument and view semantics: an incompatible contract change mints a new id instead of reinterpreting old calls.

## Compatibility and format version

`presenterId` is stored inside the existing event-data JSON, so neither the SQLite table layout nor its `SCHEMA_VERSION` changes.

After the repository's v0 phase, this semantic event-shape change would require a `SESSION_FORMAT_VERSION` bump: an older reader can accept the event, ignore the unknown field, and silently replay the wrong same-named presenter. That is an incompatible reader, not harmless optional metadata. This implementation nevertheless keeps `SESSION_FORMAT_VERSION = 0` because the repository's explicit pre-release policy pins the current session vocabulary to v0, rejects non-current stored shapes, and makes no compatibility promise until the first release. The pinned-v0 exception must not be copied into a post-v0 change.

## Verification

Focused registry tests cover typed soft validation, process-global registration and disposal, duplicate and scoped-registration rejection, `tools/change`, unknown references, and keyed/inline exclusivity. Agent-loop regressions prove the branded id is persisted as a raw string, a synchronous `tool/call` observer cannot replace the captured definition even with another object carrying the same presenter id, and synthetically skipped aborted calls still retain their captured presenter. Runtime regressions cover unknown-at-start, awaited pre-execute replacement, authoritative policy denial, around-wrapper replacement after `next()`, wrapper-authored success normalization, post-policy value replacement, single-read execution getters, and a throwing argument getter inside the finalizer-owning error boundary. ApiProxy regressions prove that an agent-scoped same-name shadow renders identically while live and after its scope is disposed, an unknown keyed id never falls back by name, and an unkeyed legacy record still follows scope/name resolution. Test-only Python executable and TypeScript JSON-RPC SDK scenarios opt in to the durable field: Python directly calls a dynamically registered keyed tool and passes a second non-updating replay, while TypeScript shadows persistent Bash without changing its model-facing schema and pins the id on all three Bash calls. The affected packages typecheck together.

## Alternatives considered

### Persist `ToolCallView` / `ToolResultView` directly

This would make the current UI union a durable session vocabulary, duplicate pure projections in every log, and require event migrations whenever card shapes evolve. Persisting the small semantic identity keeps projection code versioned by its owner and allows a missing implementation to fail generically.

### Resolve through the standing preset or tool name

A standing layer cannot distinguish multiple agent-scoped shadows of the same name, and the bug is precisely that name identifies a capability slot rather than the implementation that produced one call. Adding more scope heuristics would still guess after the original scope disappears.

### Store presenters in scoped registrations and retain disposed layers

Retaining agent scopes turns replay into a lifetime leak and makes plugin teardown/HMR ownership ambiguous. The callbacks are pure process-level projection code; only the tool definition belongs in the scoped capability layer.

### Fall back by name when a keyed id is unknown

That recreates the silent misrepresentation this change prevents. A generic card is incomplete but truthful; a same-name card can be polished and false.

## Consequences

- A plugin that opts in must mount its presenter from an unscoped host context before mounting any keyed tool definition, and must keep compatible semantics under an id for as long as its logs may be read.
- Scoped tool registration, restriction, and shadowing keep their execution semantics. Only presentation lookup for keyed events bypasses those layers.
- Removing or disabling a presenter degrades its keyed historical calls to generic cards without borrowing another tool's UI.
- Legacy unkeyed records remain best-effort scope/name replay; they cannot recover identity that was never logged.
- No shipped tool opts in, so shipped/default model-visible schemas and generated Code Mode SDKs remain unchanged. Test-only Python executable and TypeScript JSON-RPC SDK scenarios opt in solely to pin the durable event field.
