# Agent Note: Preserve tool-call identity across null SSE continuations

Status: implemented

English | [中文](2026-08-26-sse-null-tool-call-identity.zh.md)

## Problem

Some OpenAI-compatible gateways stream a tool call's id and function name in its first SSE delta, then repeat those fields as explicit null values while sending argument fragments. The DeepSeek translator treated every non-undefined field as a replacement, so a null continuation erased established identity and closed the call with an empty id and name. The loop then attempted to execute an unknown tool even though the provider had supplied a valid name.

## Decision

The DeepSeek wire types admit null tool-call id and function-name continuation fields. The translator treats null and undefined identity as absent, retains the latest non-null value for each wire index, and continues concatenating argument fragments. A later non-null value still replaces an earlier value, preserving the adapter's existing behavior outside explicit null continuations.

## Evidence and attribution

[salaheddine-11 reported the failing gateway frames and isolated the two replacement guards in Discussion #4671](https://github.com/deepseek-ai/deepseek-harness/discussions/4671). The focused regression reproduces those three frames through the JSON SSE translation entry and asserts both emitted deltas and the final tool-call block.

[argszero independently confirmed the source path and proposed a broader first-non-null rule](https://github.com/deepseek-ai/deepseek-harness/discussions/4671#discussioncomment-18167026). This bounded repair keeps the adapter's existing non-null replacement behavior while preventing only the demonstrated null overwrite.

## Testing

The translator regression covers the exact first-frame identity plus explicit-null continuation sequence. A keyless ACP composition test boots the real example with the DeepSeek adapter, serves the same null continuation over local SSE, executes the named tool, and verifies that provider passback and durable tool events retain the original call id.

## Alternatives considered

**Make the first non-null identity immutable.** Rejected because the report demonstrates null continuations, not conflicting non-null values, and freezing the first value would change how the adapter handles a provider that supplies or corrects identity later.

**Also ignore empty strings or synthesize missing identity.** Rejected as a broader repair with separate collision, persistence, and replay consequences. This decision changes only the explicit null fields demonstrated at the provider wire boundary.

## Consequences

Compatible gateways may emit explicit null identity continuations without turning a valid tool call into an empty-name call. Non-null repeats remain last-write-wins, and empty-string continuations retain their existing behavior; those cases require separate evidence and design.
