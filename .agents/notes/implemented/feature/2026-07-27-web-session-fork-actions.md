# Agent Note: Web session fork actions

Status: implemented

English | [中文](2026-07-27-web-session-fork-actions.zh.md)

## Problem

The Session store already provides a fork primitive that creates a child session from a completed-turn prefix, but the Web client has no unified interaction contract. The Session-row menu can express only “branch from the latest completed turn,” while message IconActions need to express “branch from the turn containing this message”; if the two entry points independently interpret the boundary, switching, and failure behavior, the same user action acquires two sets of semantics. Nesting a fork child beneath its source session also makes the newly selected child visible only while its ancestors are expanded and weakens the workspace manual-order model.

## Decision

The message-eligibility portion of this decision is narrowed by the [completed-turn-tail decision](../bug-fix/2026-08-02-message-fork-actions-require-completed-turn-tail.md); the shared runtime action, injection ownership, title handling, and peer-list decisions remain current.

The Web Session-row menu and message IconActions share the client runtime's `sessions.fork` action. A Session row passes `{ sessionId, increaseTitle: true }`, so it forks at the source session's last completed turn; an eligible completed-turn-tail message passes `{ sessionId, atSeq: node.seq, increaseTitle: true }`, so it forks at the turn ending at that message. The client forwards `increaseTitle` as Host fork policy. After creating the exact selected-seed child, the Host title service attempts to increment a trailing `(N)` or `（N）` from the title inside that seed without changing bracket style, or to append ` (1)` to an unnumbered title, within the configured UTF-8 byte limit. When the marker cannot fit it may reassert a non-empty bounded inherited title instead; when no inherited code point fits it adds no revision. Any accepted result is recorded as a non-pinning `fork` revision and returned with its event seq so the client settles the same higher-seq-wins projection before fork resolution, regardless of whether its push frame arrives first; a missing seed title or title service is also a no-op. A post-publication title-policy failure emits a warning but does not reject the fork, preventing a retry from creating another child. The caller opens the child after the fork succeeds and becomes locally addressable; a rejected fork leaves the source session and current selection unchanged.

`forkAt(seq)` touches the session service only in ui-conversation's apply injection layer; message components report only the event `seq`. Session rows likewise initiate the operation only through ui-workspace's injected callback. Neither presentation package owns session mutation state or duplicates the host's boundary evaluation.

Session lineage is not projected into a list hierarchy. WorkSpace mode displays source sessions and all fork children as peer rows in the manual order from `WorkspaceView.sessionIds`; every row can be opened, searched, and dragged independently. In one list mode continues to sort strictly by `updatedAt`; the Ungrouped group also sorts by recency when no workspace ledger is available. `parentId` remains available for lineage and later queries, but does not control session-list visibility.

## Alternatives considered

**Wire only the Session-row menu.** Rejected: at a message, the user has already selected more precise context; forcing them back to the list can only degrade the boundary to the latest completed turn, while the visible message branch icon would remain non-responsive.

**Allow branching only from user messages.** Rejected: settled assistant content also has a stable event `seq`, and the host places it in its containing completed turn; making only one of two visually identical branch buttons work would create an invisible behavioral difference.

**Nest fork children beneath their source by `parentId`.** Rejected: lineage is not navigation ownership; nesting requires automatic ancestor expansion to reveal the current item and prevents children from participating in the workspace's peer manual order.

**Call the session service directly from message components.** Rejected: client components must not touch `ctx` or business services; injected callbacks keep mutation in the apply world and leave components driven purely by props.

## Consequences

Users can create forks from Session rows or eligible completed-turn-tail messages; both entry points ultimately use the same runtime/host operation. Message entry points preserve the exact event boundary, while the list entry point preserves the “latest completed turn” shortcut. Successive fork titles increment through `(1)`, `(2)`, and so on instead of repeatedly appending `(1)`; titles with fullwidth parentheses retain that style. Every fork child immediately appears as an ordinary peer row, so the list no longer needs session expansion state, recursive nodes, or twist controls.

Fork failures stay silent and preserve the source selection, preventing a derivation action from disrupting the current reading position; this tradeoff also means the UI does not yet expose a failure reason or retry entry point. Host-contained title-policy failures keep the published fork successful and do not strand a hidden child behind a rejected promise. Package tests pin eligible message `seq` forwarding and Host-policy forwarding; `apps/web/tests/message-actions.e2e.ts` exercises assistant-message and Session-row branching through the assembled application and pins the resulting non-pinning title events.
