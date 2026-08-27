# Agent Note: 历史替换漂移后的非负 token 投影

Status: implemented

[English](2026-08-26-nonnegative-token-projections.md) | 中文

## 问题

[S-AN-Shu 在 Discussion #4674 中的报告](https://github.com/deepseek-ai/deepseek-harness/discussions/4674)显示，一次压缩会让 `contextBreakdown.messageTokens` 变为负数。其状态 schema 与协议 schema 都要求非负整数，因此下一次读取投影时会拒绝该值，后续每一轮都会失败。[nokkies 通过直接折叠复现了问题](https://github.com/deepseek-ai/deepseek-harness/discussions/4674#discussioncomment-18167944)，并指出缺失的不变量：O(1) 累计值并不持有带价格的节点集合，因此在应用带符号替换增量时需要下界保护。

有效的跨时代路径起点是[历史未计价替换兼容规则](2026-08-06-token-surface-unpriced-replace-compatibility.zh.md)。当影子价格协议之前的替换没有相邻声明时，该规则会让有界总量保持不动。因此，缩小表层的替换会向上漂移，而扩大表层的替换会向下漂移。如果后来一次正确计量的替换如实对扩张后的节点计价，并用更小的消息替换它，精确的带符号增量就可能超过少计的累计值。这个路径不需要互相矛盾的现行声明，也不需要部分检查点重折叠。

共享折叠还会向 `contextPressure.surfaceTokens` 供数。其协议视图已经钳制派生的 `projectedTokens`，但内部累计值为负时，状态 schema 会先拒绝该值，使协议视图无法保障公开值安全。投影检查点会持久化内部状态，因此未受保护的逻辑写入的记录可能在重启后继续存在，使会话始终无法读取。

## 决策

两个投影消费方都会在应用共享的带符号增量后钳制各自累计的表层总量。当一次如实计价的替换发生在历史向下漂移之后，并减去超过有界累计值所持有的量时，`contextBreakdown.messageTokens` 与 `contextPressure.surfaceTokens` 仍会保持非负。`foldSurfaceProjection` 继续返回生产方的精确带符号增量，也仍会拒绝范围不同的相邻声明；下界由各累计值自身负责，而不属于共享声明协议。

`contextBreakdown.stateVersion` 从 2 提升到 3，`contextPressure.stateVersion` 从 4 提升到 5。缺失或版本不匹配的记录会采用注册表位于 seq 0 的恢复下界，因此权威会话日志会在修正后的 reducer 下重新折叠，而不会复用缓存的负数值。该迁移不依赖部分检查点重折叠。

## 考虑过的替代方案

**放宽状态 schema 与协议 schema，使其接受负数总量。** 这能避开 Zod 拒绝，却会把物理上不可能的数字纳入客户端词汇，并保留已污染的检查点记录。

**仅在协议视图中钳制。** `contextPressure.projectedTokens` 已经这样处理，但内部负数值仍会在检查点验证时失败。`contextBreakdown` 还会直接公开累计值，因此只保护视图无法修复两条路径。

**持久化完整的带价格表层。** 精确减法可以避免累计值漂移，但每条模型可见消息都会让各投影检查点多出一个节点。影子价格协议正是为了让这些投影状态保持 O(1)。

## 后果

持续折叠且完整计量的日志不受影响，仍会与带位置的测量服务一致。历史未计价替换在缩小表层时可能向上漂移，在扩大表层时可能向下漂移。当后来精确的声明超过向下漂移的有界累计值时，投影选择保守地低估为零，而不是产生无效负数：`contextPressure` 会在下一个提供方用量样本处重新锚定，`contextBreakdown` 则从零开始继续累计。会话保持可读并可继续运行。

两个单元的既有检查点都会因版本提升而重折叠一次。协议字段与会话事件均未变化，因此客户端和已记录 transcript 无需迁移。

## 测试

token-meter 投影套件会依次折叠一条小型追加事件、一次扩大表层且符合历史兼容规则的未计价替换、针对扩张后节点如实计价的相邻声明，以及一次与声明匹配的小型替换。测试断言未计价步骤让有界投影低于带位置价格，然后精确声明会把未钳制的 reducer 推到负数。回归测试随后要求状态 schema 接受归零后的内部总量，并要求由此得到的两个协议视图都能成功解析。检查点测试钉住版本 3 和 5，并证明零 I/O 视图会省略版本 2 和 4 的记录，使恢复过程在修正后的 reducer 下从 seq 0 重新折叠。

headless 示例负责组装后的回归覆盖。其无密钥 `token-projection-recovery` 场景会持久化同一条有效跨时代序列，并使用 token-meter 服务本身为现行相邻声明计价。它恢复会话，在下一轮开始前对真实的 `contextBreakdown`、`contextPressure` 值及其检查点记录进行快照，然后通过 replay 适配器继续同一会话。缺少累计值保护时，driver 会因 `messageTokens` 为负的 schema 错误而退出；加入保护后，两个内部总量都为零，记录版本分别为 3 和 5，下一轮以 `TOKEN PROJECTIONS RECOVERED` 完成。
