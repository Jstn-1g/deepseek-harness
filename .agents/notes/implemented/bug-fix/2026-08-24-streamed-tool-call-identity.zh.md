# Agent Note: 保留流式工具调用身份

Status: implemented

[English](2026-08-24-streamed-tool-call-identity.md) | 中文

## 问题

某些兼容 OpenAI 的流会先发送可用值，随后又把工具调用的 `id` 或函数名重复为一个空字符串、null 或非 string 占位值。DeepSeek 直连适配器的转换器曾把每个非 undefined 的后续值都视为权威值，因此后来的占位值可能抹去已经建立的身份。始终没有提供 id 的流还会用 `id: ''` 关闭。由于转换器会发射权威 `block-end`，共享组装器的增量回退无法修复这个最终块。空 id 随后会传入 assistant 工具调用、`tool/call` 和 `tool/result`；严格的会话校验会在重新加载时正确拒绝该持久化事件日志。

只依赖索引的回退并不充分。不同响应会复用块索引，而客户端对话和轨迹投影会在整个会话中按调用 id 关联工具生命周期。回退值还可能与合法的兄弟 id（例如 `call-0`）冲突。任何一种情况都会让两个调用共享同一身份，可能把结果附着到错误调用，或在工具已经运行后才失败。

## 决策

DeepSeek 直连适配器的转换器只记录工具调用 id 和函数名中运行时为非空 string 的值。每个转换流都拥有全新的 UUID 命名空间；没有可用提供方 id 的调用会获得 `call_<32 位十六进制>_<块索引>`。增量分片使用这个临时值，后来出现的可用提供方 id 会替换它。在 `[DONE]` 时，转换器会先保留每个非空提供方 id，再最终确定缺失 id，并在合成基础值冲突时依次探测 `_1`、`_2` 等后缀。保留调用中的重复非空提供方 id 不会被改写，而是在发射任何权威块前以 `MALFORMED_RESPONSE` 拒绝；loop 会把该失败交给常规请求错误恢复边界。`max-tokens` 响应会在身份校验前丢弃可能已截断的调用，因此它们不会污染安全文本；提供方终止错误同样会保留原始失败，不会因绝不可能分发的调用存在重复 id 而被替换。

对于只有增量分片的适配器，`BlockAssembler` 会忽略空 id 与名称增量，先保留所有非空兄弟 id，再按块顺序为缺失调用合成经过冲突探测的 id。未提供命名空间的直接消费方会惰性创建 UUID。Agent loop 则提供 `modelStepCallIdNamespace(turn, step)`，把持久化的 1-based 坐标编码为固定宽度的 32 位十六进制值；token-meter 在重新组装被引用的分片时使用同一 helper。因此，无密钥回放可以把持久化的原始空 id 增量交给新的 loop，并复现与存活执行完全相同的 id。保留调用中的重复兄弟 id 会在分发前按 `MALFORMED_RESPONSE` 路由，包括 loop 的常规请求错误重试边界。显式 `block-end` 的内容仍具有权威性且绝不被改写，从而保持已记录流与已组装消息一致。

转换器不会虚构函数名；始终没有收到名称的调用会携带有效 id，沿用现有的成对 `UNKNOWN_TOOL` 结果路径。会话校验仍然严格，因此已有的损坏日志仍需显式离线修复，不能在读取时静默修改。

## 证据与归因

[wujason759 在 Discussion #2169 中的报告](https://github.com/deepseek-ai/deepseek-harness/discussions/2169)展示了完整的持久损坏链，[zhangsheng377 在 Discussion #4385 中的报告](https://github.com/deepseek-ai/deepseek-harness/discussions/4385)又独立复现了该问题。本设计向以下工作致谢：[guzhou0102 在 #2855 中提出的共享组装器方案](https://github.com/deepseek-ai/deepseek-harness/discussions/2855)、[Zn-Dk 在 #4365 中提出的源端回退](https://github.com/deepseek-ai/deepseek-harness/discussions/4365)、[lanjie8 的空字符串适配器保护与回归测试](https://github.com/lanjie8/deepseek-harness/commit/1e635edf25baf1f5728699af1b5b34f10d3ac26a)、[zoahdev 更早的显式 null 处理](https://github.com/zoahdev/deepseek-harness/commit/6ccaab67a6645a7c9d8e4c76409fa13c810ef62f)，以及 [udsy19 的真实适配器 fixture 与权威块分析](https://github.com/udsy19/dsh-toolcall-stream-repair/commit/e89f4a443050ec34935ae244d2f64ac3d00aba34)。本实现组合了这些层次，但不声称最初发现问题，也不声称代码共同作者身份。

## 测试

转换器回归测试覆盖有效身份后出现空值和 null 后续值、完全缺失与并行 id、合成值与提供方值冲突、重复提供方 id、保留安全文本的 max-token 裁剪，以及提供方终止错误的保留。共享组装器测试覆盖随机默认值、相同原始分片的确定性重组、命名空间坐标校验、空后续值、重复组装稳定性、冲突探测、重复值拒绝和 max-token 重复调用裁剪。Agent loop 回归会运行两个连续的缺失 id 与缺失名称响应，验证不同且成对的 `UNKNOWN_TOOL` 结果，在新会话中从相同原始步骤分片重建相同 id，保留通过请求错误边界传播的 `MALFORMED_RESPONSE`，并覆盖重试。Token-meter 会证明引用的缺失 id 分片使用同一命名空间且不会调用随机值；客户端 runtime 回归会把连续合成 id 投影为两个不同的生命周期上下文。会话套件保留空 id 的反向校验。一个无需密钥的 ACP 组合测试会让一个保留 id 与两个完全缺失 id 依次通过真实 DeepSeek 适配器、提供方回传、持久历史和重新加载。

## 考虑过的替代方案

**加载会话时容忍或修复空 id。** 已否决，因为读取时合成无法在 assistant 调用、`tool/call` 与 `tool/result` 之间安全地重建同一个身份，还可能把结果附着到错误的调用。持久化边界继续保持严格。

**在共享组装器中改写每个权威 `block-end`。** 已否决，因为这会使适配器已记录输出与持久组装消息不一致。发射权威块的适配器负责保证块有效；共享回退只服务于只有增量分片的流。

**缺少 id 或名称时拒绝整个响应。** 已否决，因为缺失 id 有安全的关联回退，而缺失名称已经会生成受控的 `UNKNOWN_TOOL` 结果。丢弃响应会扩大重试与失败策略的变更，却不会改善持久性。保留调用中重复的非空提供方 id 不同：其声明的身份含义不明确，因此响应会在分发前被拒绝；已因 `max-tokens` 而不可用的调用则直接丢弃。

**只使用 `call-{块索引}`。** 已否决，因为每个响应都会重新开始块索引，而且提供方可能合法发出同一个字符串。会话级客户端投影要求不同工具生命周期保留不同 id。

**在每个共享组装器中都使用全新 UUID。** 对直接消费方保留为安全默认值，但对持久化 agent 分片予以否决：原始增量仍带着缺失 id，因此无密钥回放与 token-meter 在重新组装时会生成不同 UUID。持久化的 turn/step 配对有界，并且在存活与回放会话中保持稳定；同一步骤最多只会保留一个成功 assistant 响应，因此已经足够。特意不纳入重试序号，因为失败尝试不一定留下可重建的终止分片。

**从会话或最后一条消息 id 派生稳定命名空间。** 已否决，因为这些值由调用方控制，长度可能不受限，而且无密钥回放会话有意使用不同的存活会话 id。1-based turn/step 坐标已持久存在于每个被引用的 `assistant/chunk` 及其 `assistant/message` 中。

## 后果

新的 DeepSeek 格式异常流不会再持久化空工具调用 id，后来的空占位值也无法抹去有效身份。DeepSeek 原生合成仍以每个流的 UUID 为作用域；共享纯增量 agent 合成按每个已保留 turn/step 确定，因此连续步骤互不相同，而回放与 token-meter 会复现同一个 id。这些命名空间属于会话范围内的关联，并不是全局提供方 id 注册表。兄弟提供方冲突会在权威块前解决，保留调用中重复的提供方身份则会在分发前失败；被截断的调用会直接丢弃，不会连带丢失安全文本。极少数临时增量冲突因此可能以不同的最终 id 关闭；这是有效行为，因为块索引负责关联流，而 `block-end` 具有权威性。缺失名称会沿用现有工具结果路径，同时不会破坏重新加载。已有的损坏会话日志不会被改动，仍需使用独立的离线修复工作流。
