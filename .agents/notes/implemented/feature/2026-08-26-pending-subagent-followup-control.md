# Agent Note: Direct-parent pending subagent follow-up control

Status: implemented

English | [中文](2026-08-26-pending-subagent-followup-control.zh.md)

## Problem

A continuable parent can enqueue several later turns through `send_message`, and acceptance returns a stable `MessageId` before the child claims the work. Plans can change while those messages wait. The parent needs to see and revoke one stale follow-up without interrupting active work, clearing unrelated inbox entries, or introducing a second queue beside the Agent inbox.

The control also needs an honest answer when no live Activation exists. Clean lifecycle disposal normally logs cancellation of unclaimed inbox rows, but a crash or persistence gap can leave durable history with insertion evidence while no live inbox exists, or omit accepted work lost before its insertion flushed. Without a resident owner and cross-process lease, this process cannot promise a stable inspection or cancellation point. Treating absence as an empty queue or a failed cancellation would claim knowledge the process does not have.

This record is a narrow refinement of [continuable subagent conversations](2026-07-28-continuable-subagent-conversations.md). It preserves one Agent inbox as the execution order and keeps [current-turn interruption](2026-08-06-continuable-subagent-interrupt.md) separate from queued-message cancellation.

## Decision

`SubagentRuntime.listPendingFollowups(parent, childId)` and `cancelPendingFollowup(parent, childId, messageId)` operate only on a resident, non-closing continuable Activation owned by the exact live direct parent Agent. A stale replacement Agent, ancestor, sibling, host-user address, or other session cannot inspect or mutate the queue. An absent or closing Activation raises `PENDING_MESSAGES_UNAVAILABLE`; neither operation cold-resumes a child.

Eligibility is narrower than the child inbox. The service considers only `next-turn` entries whose source is a coordinator relay carrying the same direct parent session id. It excludes the initial task, child-local messages, injected context, settlement or report notices, entries from another sender, and work already claimed into a turn. The service snapshot preserves inbox FIFO order and returns each eligible entry's stable `MessageId` plus borrowed immutable content for trusted same-process presentation adapters.

Cancellation rechecks the same eligibility immediately before calling `Inbox.remove(messageId)`. Claim and cancellation therefore share one synchronous process-local cutoff. If cancellation wins, the inbox records its ordinary `agent/inbox/spliced` cancellation and a later claim cannot see the id. If claim wins, or the id is already cancelled or unknown on that live child, cancellation returns `false` and never interrupts the active turn.

## Model-facing projection

The root `@deepseek-ai/dsh-tool-subagent-control` plugin registers `list_pending_messages` and `cancel_pending_message` beside `send_message` and `interrupt_agent`. Listing requires a direct `subagent_id`; optional snapshot-relative `offset` and `limit` fields default to 0 and 20, and the limit is capped at 100. Each row exposes the stable message id and a single-line preview capped at 160 Unicode code points; non-text blocks contribute only a type marker. The result also reports the snapshot total and a next offset when another page exists.

Cancellation requires the same direct `subagent_id` and one listed `message_id`, then returns only `{ cancelled: boolean }`. Both tool descriptions state the resident direct-parent limit, excluded message classes, claim race, and absence of current-turn interruption. A caller relists after any mutation because offsets and membership belong to one snapshot.

## Durability and deferred scope

Successful cancellation reuses the Agent inbox's logged canceled-splice vocabulary; it adds no Session event, queue carrier, wire field, SDK operation, Task, or result promise. The process-local snapshot itself is not durable. Recovering or controlling accepted-but-unclaimed work after the Activation disappears requires a durable mailbox and cross-process ownership protocol.

Pending follow-ups retain the inbox's sole FIFO order. Reorder, move-to-front, priority, and replace operations remain absent. They require separate decisions for source ownership, claim races, observable ordering, and whether replacement preserves or creates a `MessageId`; none is implied by list and cancel.

## Verification

Service coverage pins exact-live-direct-parent authority, source filtering, FIFO identity, cancellation logging, wrong-parent and stale-parent rejection, disposal and non-resident unavailability without cold resume, cancel-first exclusion from later claims, and claim-first `false` without `Agent.cancel()`. Tool coverage uses a real composed Agent, continuation manager, persistence, and tool pipeline to pin bounded previews, pagination, repeated cancellation, durable cancellation evidence, and absence of the cancelled content from model history. The assembled keyless application transcript pins the model-visible schemas and results.

## Alternatives considered

**Expose the whole child inbox.** Initial input, child-local context, internal notices, and messages from other sources have different owners and authority. Restricting eligibility to exact-parent coordinator relays prevents a queue utility from becoming a general inbox inspection capability.

**Cold-resume before listing or cancellation.** Resume reconstructs persisted pending rows and may immediately admit them, turning a read or cancellation attempt into execution. Conversely, absence of a persisted row cannot prove that accepted work was not lost before flush. Truthful non-resident control needs mailbox freshness, a cross-process lease, and a claim hold rather than implicit resume.

**Maintain a second manager queue.** A manager-owned queue could provide richer mutation, but it would compete with the Agent inbox for execution order and reverse the single-inbox decision. The control instead reads and mutates the authoritative inbox directly.

**Add reorder, priority, replace, or active-turn cancellation together.** Those operations alter execution policy or current work rather than revoking one unclaimed message. Keeping them absent makes `MessageId` cancellation one atomic claim race and leaves current-turn control with `interrupt_agent`.

## Consequences

An exact live direct parent can correct stale queued instructions before they start, with stable identities, bounded model output, and logged cancellation evidence. The child keeps one FIFO, active work and unrelated messages remain untouched, and a stale discovery result cannot grant authority.

The capability is intentionally unavailable for cold or closing children and offers no stable control point for accepted work after a process crash. It provides no reorder, priority, replace, read receipt, per-message result, or cross-process coordination. Those costs preserve truthful state reporting and avoid widening queue authority beyond the concrete direct-parent consumer.
