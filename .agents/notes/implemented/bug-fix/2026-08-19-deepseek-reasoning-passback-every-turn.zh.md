# Agent Note: DeepSeek reasoning passback on every reasoned turn

Status: implemented

[English](2026-08-19-deepseek-reasoning-passback-every-turn.md) | 中文

## Problem

`dsh-llm-deepseek` 只在同时携带工具调用的 assistant 轮次上，才把 `reasoning_content` 回放进历史。DeepSeek 思考模式文档在这类轮次上要求该字段，在其他轮次上会忽略它，因此在普通轮次上不回传能省下输入 token，对 `api.deepseek.com` 而言没有任何可观测的损失。

但该端点不是这个适配器唯一服务的对象。`Config.baseURL` 可以把它指向任何 OpenAI 兼容端点，包括把 DeepSeek chat-completions 对话重新编码转发给其他厂商的网关。这类网关在协议上没有承载上游思考签名的字段，只能对回放的思维链取哈希来恢复它。于是模型未调用工具就作答的轮次到达网关时完全不带推理文本，签名查找落空，重建出的对话与记录中的对话产生分叉。Agent 运行的大多数轮次都会调用工具，所以这个损失只在纯作答轮次上出现，表现为偶发。

当前请求显式关闭 thinking 时，DeepSeek 会施加相反约束：任意历史 assistant 消息携带 `reasoning_content` 都会让请求以 HTTP 400 失败。会话可能含有更早启用轮次的推理，随后选择 `off`、运行 session-title 请求，或使用 thinking 策略已关闭的部署。无条件回传会让这些请求都在模型作答前失败。

## Decision

`serializeAssistant` 对每个内容携带推理的 assistant 轮次都发出 `reasoning_content`，与是否有工具调用无关。只有 `resolveThinking` 返回 `disabled` 时，最终请求组装才会从全部历史 assistant 消息中移除该字段；启用请求和采用提供方默认值的请求会保留它。没有推理块时仍然不发出该字段，因此非思考轮次的行为不变。文本与图片请求共享这一步最终组装。

回放文本与提供方流式下发的内容逐字一致：`translate.ts` 会把一次响应的整个 `reasoning_content` 通道累积进单个推理块，因此 `serializeAssistant` 中的拼接只连接一个成员，对回放取的哈希与对原始下发取的哈希相同。

## Alternatives considered

- **用 `Config` 开关选择回传策略。** 启用请求和采用提供方默认值的请求仍需回放，以供网关恢复上游签名。开关虽能换回一个轮次的思维链输入 token，但设置错误会让会话静默地无法重建。关闭 thinking 的请求面对的是提供方拒绝，并非部署偏好，因此由解析后的请求模式选择省略，无需再加旋钮。
- **根据 `baseURL` 判断。** 一个端点是否会转发给其他厂商，无法从它的主机名读出：内部端点可能直连代理 DeepSeek，公网端点也可能转发。适配器只能对自己看不透的部署方式做猜测。
- **只检查请求的 `reasoningEffort`。** Session-title 用途和部署策略也能把当前请求解析为 disabled。从解析后模式执行过滤，可以覆盖所有路径，不必在文本与图片序列化中重复规则。
- **改为持久化签名，如 `dsh-llm-pi-ai` 的做法。** 该适配器在 replay state 中按块持久化 `thinkingSignature`，因为它的提供方会把签名放在协议里。DeepSeek chat-completions 不暴露签名，所以这个适配器没有可持久化的东西，回放文本是唯一通道。

## Consequences

每个含推理且不带工具调用的轮次，都会在后续启用请求和采用提供方默认值的请求中按其思维链计入输入 token。只要解析后模式保持兼容，新增文本就位于该轮次所在位置且内容相同，因此组装出的前缀保持稳定。切换到 disabled 会省略历史字段，并可能从首条变化的消息起失去缓存复用，但同时避免其输入 token 和提供方拒绝。

`WireAssistantMessage.reasoning_content` 记录了两种回传状态，包 README 在请求和 Model Experience 小节中陈述了解析后模式规则。

## Testing

`tests/serialize.spec.ts` 固定了直接 assistant 序列化、每请求强度、部署策略与 session-title 用途产生的 disabled 解析、启用与提供方默认值下的回传，以及图片请求路径。关闭 thinking 的工具调用用例证明移除推理时会保留 `tool_calls`，显式非 `off` 强度则证明可重新启用默认值为 `off` 的适配器。编写式 keyless 场景 `snapshots/sdk/reasoning-off-history` 会先重建一条已持久化、含推理的 assistant 轮次，再驱动请求解析为 `off` 的第二个 SDK 轮次；replay 负责覆盖组装后的会话路径，而序列化器测试仍是 DeepSeek 协议省略行为的权威证明。
