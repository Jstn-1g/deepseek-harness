# Agent Note: 有状态 MCP 会话过期会淘汰一个 client 世代

Status: implemented

[English](2026-08-24-mcp-expired-session-recovery.md) | 中文

## Problem

[MCP 重连 supervisor](../feature/2026-08-06-mcp-client-auto-reconnect.zh.md) 最初只把 transport 关闭作为健康信号。有状态 Streamable HTTP 服务器可能在 SDK client 和 transport 仍保持打开时忘记或淘汰会话。之后每次 `tools/call` 都会以 HTTP 404 或旧式 `McpError(-32001, "Unknown or expired MCP session")` 失败，但 supervisor 收不到关闭事件，因此同一批过期工具定义会无限期地继续可调用。讨论 #3489 提供了现实环境中重复发生的失败 trace。

SDK 还会把 `-32001` 用于普通请求超时。因此，会话恢复不能只按数字代码分类，也不能安全重放失败的工具，因为 MCP 工具 annotation 并未为任意写操作建立幂等边界。

## Decision

`tools.ts` 只观察其确切、未缓存 `tools/call` 请求的 rejection。对于 Streamable HTTP 世代，只有确切的 SDK client transport 仍公开其附加到失败请求上的 `sessionId` 时，HTTP 404 才会被接受；这正是协议要求发送全新 Initialize 请求的条件。代码与完整诊断都确切表示未知／过期会话的 SDK `McpError` 是窄范围旧式信号。无状态 404、普通 `-32001` 超时、身份验证和其他 HTTP 错误、一般的相似错误、已 resolve 的 MCP `isError` 结果以及 stdio 调用仍是普通工具失败。executor 会重新抛出原始对象，绝不重试或重放该调用。

第一个失效信号会清除当前所有权，并同步撤下已知失效世代的工具。并发失败和旧定义的迟到失败随后无法通过世代 fence，因此不能再安排替代 client，也不能淘汰已经恢复的 client。工具发现在 registry swap 前和异步返回后都会检查 fence，因此已经在执行中的 `tools/list` 无法重新发布过期世代。

淘汰流程会关闭确切的旧 client，并通过现有的五秒 barrier 等待其 transport 关闭信号。若缺少关闭信号，则会以失败关闭（fail closed）方式停止，而不允许会话重叠。稳定窗口以同步观察到失效的时刻为准，而不是等待关闭后的时刻，因此缓慢关闭无法洗白重复过期会话的尝试预算。确认关闭后会进入现有的有界重连预算、退避、全新 `Client` 构造、Initialize 和完整 `tools/list` 同步。自动重连禁用时，已知失效工具仍保持撤下，日志会明确指出需要手动重载或重启 Host。普通 transport-close 行为不变：短暂中断期间通常保留上一份正常定义；若断连与正在进行的 registry swap 竞态，则会以失败关闭方式撤下旧定义。

dispose（资源释放）拥有所有进行中的淘汰工作：它会取消已设置的重连 timer，等待连接与淘汰工作以及串行工具同步队列，然后撤下最终持有的定义。每个世代——包括工具列表变化 notification 创建的定义——只捕获属于自己的当前世代 predicate 和失效 hook。

## Alternatives considered

**重连后重放触发恢复的工具调用。** 已否决，因为服务器可能在丢失响应前已经执行写操作，而 MCP annotation 无法证明任意工具调用具有幂等性。恢复只服务于后续显式调用。

**把每个 Streamable HTTP 请求失败或无状态 404 都视为会话死亡。** 已否决，因为身份验证失败、请求超时、服务器应用错误和 SDK 的 SSE 恢复都不能证明会话已丢失。只有失败的 client transport 仍携带 MCP 会话 ID 时，HTTP 404 才是生命周期信号；否则 bridge 要求匹配报告中观察到的窄范围旧式 fingerprint。

**匹配所有代码为 `-32001` 的 `McpError`。** 已否决，因为已安装的 MCP SDK 会把该代码用于 `RequestTimeout`；这样做会把普通慢调用变成破坏性的连接抖动。

**在重新发现前继续注册已知失效工具。** 已否决，因为这些定义已经确认无法完成调用；如果重连禁用或关闭 barrier 失败，它们否则会成为永久的重复错误入口。

## Testing

单元测试使用真实 SDK error class 和模拟的多世代 client。它们证明：错误对象身份与单次协议调用保持不变、owner hook failure 被收容、有状态 HTTP 和旧式分类命中、无状态 HTTP／超时／错误代码／一般相似错误／result-level 负例不会命中、并发失败只创建一个替代世代、过期世代不能淘汰新世代、工具立即撤下、进行中的发现受 fence 约束、全新世代执行、重连禁用行为、关闭超时失败、关闭延迟下仍按观察时刻计算尝试预算，以及 stdio 隔离。

无密钥 E2E fixture 会运行真实的有状态 `StreamableHTTPServerTransport`。会话 1 提供一个工具，随后在服务器端被移除且不发送关闭通知；下一个 POST 会收到真实 HTTP 404。触发调用失败且不会重放，会话 2 使用不同 ID 完成初始化，完整发现会以 `probe_v2` 替换 `probe_v1`，并且只有后续显式调用才会进入第二个 handler。无密钥 assembled snapshot 会让真实 Loader/ACP 组合连接同一个本地模型与 MCP 服务器：warm-up 等待发现完成，首个模型可见请求发布 MCP 工具，一个携带会话 ID 的调用收到有状态 404，下一次请求及其已记录 header 不再包含该工具。测试还固定了向上返回的确切错误，并证明失败调用没有被重放。

## Consequences

- 静默过期的有状态 HTTP 会话会通过与其他连接丢失相同的有界生命周期机制恢复，而不是让之后每次调用永远失败。
- 已知失效的工具 schema 在恢复期间会消失，因此该间隙内发出的请求具有不同的模型可见工具前缀；恢复后未变化的 schema 会以同一确定性公开名称返回。
- supervisor 增加了第二个、经过窄范围证明的健康信号，但不会变成通用 HTTP 重试层。
- 失败调用仍对模型或调用方可见，由其决定后续重试是否在语义上安全。
