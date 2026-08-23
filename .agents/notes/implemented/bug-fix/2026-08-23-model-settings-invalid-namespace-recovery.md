# Agent Note: Models diagnoses unavailable provider settings without activating them

Status: implemented

English | [中文](2026-08-23-model-settings-invalid-namespace-recovery.zh.md)

## Problem

Cold-start settings validation intentionally fails a whole namespace when its stored section cannot be served and no last-good value exists. The pi-ai plugin registers its configurable-provider directory before it registers settings, so a rejected `llm-pi-ai` section leaves the directory visible while every route from that section stays inactive and no settings descriptor exists.

The Models page joined those directory entries to the absent descriptor. Its known-provider Add action selected a target whose editor could not open, while custom-provider creation stayed disabled because the missing schema supplied no protocol choices. The page gave no explanation or recovery instruction even though the file-backed settings provider and the global Settings header still retained a namespace-independent document-open action.

## Decision

The Models join records each nonempty directory `settingsNs` that has no matching settings descriptor, deduplicated across its routes. The page names those namespaces in a warning and excludes their routes from known-provider Add targets. Other namespaces remain editable.

The warning uses the settings provider's existing `hasDocument` fact. A file-backed Host directs the operator to the global **Open configuration file** action; another provider directs them to its settings source. Both instructions require repairing or removing the affected section and restarting, because a namespace that failed initial registration installed no watcher that could retry its owner live.

No invalid value becomes active. The settings service keeps whole-section fail-loud-at-rest semantics, pi-ai still requires an explicit API for an unknown model on a mixed-protocol provider, and no raw stored value crosses the wire.

## Alternatives considered

**Keep every directory row addable.** Rejected because selecting a route whose namespace has no descriptor can only return to the same Add actions; it presents an operation that cannot open an editor.

**Salvage valid sibling routes from the rejected namespace.** Rejected because it changes the intentional atomic settings policy and silently chooses per-route behavior for every cross-field validation failure.

**Expose an invalid descriptor or add an unregistered reset operation.** Rejected for this fix because the settings service retains neither a schema-safe invalid descriptor nor a validation diagnostic, and a raw wire view could expose fields that the missing schema would otherwise redact. Such a change requires a separate settings API and security decision.

**Add another document-open button inside Models.** Rejected because the Settings shell already owns one global action shown above every settings section. The warning points to that action instead of duplicating its state and native-open failure handling.

## Consequences

An invalid stored provider section remains inactive and still requires operator correction plus restart. Models now distinguishes that condition from an ordinary dormant route, explains the recovery path, and never offers the affected routes as writable form targets. File-backed loopback deployments retain a one-click path to the document; non-file providers retain only the instruction to repair their owning source.

The real Loader composition test pins the cold-start state and the surviving `documentPath`/`prepareDocument` facts. Store and component tests pin missing-namespace deduplication, document-aware copy, and Add-target filtering; the Settings-shell tests continue to pin the global document action independently of registered namespaces.
