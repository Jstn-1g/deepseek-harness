# Agent Note: Step continuation is independent of the sticky turn outcome

Status: implemented

English | [中文](2026-08-26-step-continuation-independent-of-turn-outcome.zh.md)

## Problem

The agent loop used one nullable value for two different decisions: whether the latest step requires another model request and which reason the durable `turn/end` reports. Keeping `max-tokens` sticky in that value preserves a truncated turn's final reason, but it also leaves the value non-null when a later tool-calling step returns `null` to require another request. With no next-step inbox content, both stop checks can then close the turn after the tool result is logged but before the model reads it.

## Decision

The loop tracks the latest step's stop signal separately from the durable turn outcome. On the normal step-completion path, a `null` step signal tells the default loop to continue toward the next model request, including when an earlier step made `max-tokens` the sticky turn outcome. Non-null step signals alone drive the normal empty-pre-step stop, `agent/turn-stopping`, and final break. Rejected pre-step admission, abort or disposal, and thrown failures retain their existing terminal precedence and set `blocked`, `aborted`, or `error`; the continuation rule does not override them. The durable outcome retains `max-tokens` only across later normally completed steps, so those steps do not change the eventual `turn/end` reason.

The tool result remains model-visible through the session log rather than an inbox message. The continuation therefore does not depend on a tool adding `additionalContexts` or any plugin steering the turn again.

## Alternatives considered

**Drive continuation from the sticky durable outcome and fix only the final break.** Rejected because the empty-pre-step check would still terminate the next iteration before the model request.

**Clear the sticky `max-tokens` outcome when a tool requires continuation.** Rejected because it would let a later completed step downgrade the durable reason and hide that the turn was truncated.

## Verification

The focused loop regression runs one `max-tokens` step, steers the same turn into an ordinary tool call, and requires a third model request containing the logged tool result. It also pins one turn with three balanced steps and a final `max-tokens` reason. Existing loop coverage keeps the ordinary completed, tool continuation, concluding tool, and cross-turn reason cases unchanged.

## Consequences

On the normal/default path, every non-concluding tool result reaches a following model request even when an earlier step exhausted its output limit. The extra request occurs only where the step already declared that continuation was owed; rejection, abort or disposal, and thrown failures still close through their existing outcomes. Final turn reporting and durable event formats remain unchanged.
