# Agent Note: DeepSeek reasoning passback on every reasoned turn

Status: implemented

English | [中文](2026-08-19-deepseek-reasoning-passback-every-turn.zh.md)

## Problem

`dsh-llm-deepseek` replayed `reasoning_content` in history only on assistant turns that also carried tool calls. DeepSeek's thinking-mode guide requires the field there and ignores it elsewhere, so withholding it on plain turns bought input tokens back with nothing observable lost against `api.deepseek.com`.

That endpoint is not the only one this adapter serves. `Config.baseURL` points it at any OpenAI-compatible endpoint, including a gateway that re-encodes a DeepSeek chat-completions conversation for another vendor. Such a gateway has no wire slot for the upstream thinking signature and recovers it by hashing the replayed chain of thought. A turn the model answered without calling a tool therefore reached the gateway with no reasoning text at all, the signature lookup found nothing, and the reconstructed conversation diverged from the recorded one. Agent runs call tools on most turns, so the loss appeared only at plain-answer turns and looked intermittent.

DeepSeek applies the inverse constraint when the current request explicitly disables thinking: any `reasoning_content` on a historical assistant message makes the request fail with HTTP 400. A session can contain reasoning from an earlier enabled turn and later select `off`, run a session-title request, or use a deployment whose thinking policy is disabled. Unconditional passback made each of those requests fail before the model could answer.

## Decision

`serializeAssistant` emits `reasoning_content` for every assistant turn whose content carried reasoning, independent of tool calls. Final request assembly removes that field from all historical assistant messages only when `resolveThinking` returns `disabled`; enabled and provider-default requests retain it. An absent reasoning block still emits no field, so a non-thinking turn is unchanged. Text and image requests share this final assembly step.

The replayed text is byte-exact with what the provider streamed: `translate.ts` accumulates the whole `reasoning_content` channel of one response into a single reasoning block, so the join in `serializeAssistant` concatenates one member and a hash taken over the replay matches a hash taken over the original delivery.

## Alternatives considered

- **A `Config` switch selecting the passback policy.** Enabled and provider-default requests still need the replay for gateways that recover an upstream signature. A switch would buy back one turn's chain of thought in input tokens at the cost of a wrong setting that silently makes a session unreconstructable. Disabled requests have a provider rejection rather than a deployment preference, so the resolved request mode selects that omission without another knob.
- **Deciding from `baseURL`.** Whether an endpoint forwards to another vendor is not readable from its host: an internal endpoint may proxy DeepSeek directly and a public one may forward. The adapter would be guessing at a deployment it cannot see through.
- **Checking only the request's `reasoningEffort`.** Session-title purpose and deployment policy can also resolve the current request to disabled. Filtering from the resolved mode covers every path without duplicating its rules in text and image serialization.
- **Carrying the signature durably instead, as `dsh-llm-pi-ai` does.** That adapter persists `thinkingSignature` per block in its replay state because its providers put the signature on the wire. DeepSeek chat-completions exposes none, so this adapter has nothing to persist and the replayed text is the only channel.

## Consequences

Every reasoned tool-call-free turn costs its chain of thought in input tokens on later enabled and provider-default requests. The added text sits at that turn's position and is identical while the resolved mode stays compatible, so the assembled prefix remains stable. A switch to disabled omits the historical fields and can lose cache reuse from the first changed message, but it avoids both their input tokens and the provider rejection.

`WireAssistantMessage.reasoning_content` documents both passback states, and the package README states the resolved-mode rule in the request and Model Experience sections.

## Testing

`tests/serialize.spec.ts` pins direct assistant serialization, disabled request resolution from per-request effort, deployment policy, and session-title purpose, enabled and provider-default passback, and the image request path. The disabled tool-call case proves that removing reasoning preserves `tool_calls`, while an explicit non-`off` effort proves that an `off` adapter default can be re-enabled. The authored keyless `snapshots/sdk/reasoning-off-history` scenario reconstructs a persisted reasoned assistant turn before a second SDK turn whose request resolves to `off`; replay owns the assembled session path, while the serializer tests remain the authoritative proof of DeepSeek wire omission.
