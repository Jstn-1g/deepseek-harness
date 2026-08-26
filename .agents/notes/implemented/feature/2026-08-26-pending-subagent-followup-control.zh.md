# Agent Note: 直接父级待处理 subagent follow-up 控制

Status: implemented

[English](2026-08-26-pending-subagent-followup-control.md) | 中文

## 问题

可继续 parent 可以通过 `send_message` 排入多个后续轮次，而 child 领取工作之前，接受操作就会返回稳定 `MessageId`。这些消息等待期间，计划可能发生变化。parent 需要查看并撤销一条陈旧 follow-up，同时不打断活跃工作、不清除无关 inbox 条目，也不在 Agent inbox 旁引入第二条队列。

没有在线 Activation 时，该控制也必须给出如实答案。正常的生命周期 dispose 通常会把尚未领取的 inbox 行记录为已取消，但崩溃或持久化缺口可能让持久历史保留插入证据而不存在在线 inbox，也可能漏掉在插入记录 flush 前丢失的已接受工作。没有驻留所有者和跨进程租约时，当前进程无法承诺稳定的检查或取消点。把缺失状态当作空队列或取消失败，会宣称该进程并不掌握的信息。

本记录对[可继续的 subagent](2026-07-28-continuable-subagent-conversations.zh.md)作出窄化改进。它保留一个 Agent inbox 作为执行顺序，并使[当前轮次中断](2026-08-06-continuable-subagent-interrupt.zh.md)与已排队消息取消保持独立。

## 决策

`SubagentRuntime.listPendingFollowups(parent, childId)` 与 `cancelPendingFollowup(parent, childId, messageId)` 只作用于由确切在线直接 parent Agent 拥有、处于驻留且未关闭的可继续 Activation。陈旧的替代 Agent、ancestor、sibling、host-user 地址或其他会话不能检查或变更队列。Activation 不存在或正在关闭时会抛出 `PENDING_MESSAGES_UNAVAILABLE`；两个操作都不会冷恢复 child。

符合条件的范围比 child inbox 更窄。服务只考虑来源为 coordinator relay、且携带同一直接 parent 会话 id 的 `next-turn` 条目。它会排除初始任务、child 本地消息、注入上下文、结算或 report 通知、其他发送方的条目，以及已经领取到轮次的工作。服务快照保留 inbox FIFO 顺序，并返回每条符合条件的条目的稳定 `MessageId`，以及供可信同进程展示适配器使用的借用式不可变内容。

取消会在调用 `Inbox.remove(messageId)` 前立即重新检查相同条件。因此，领取与取消共享一个同步的进程内截止点。如果取消先发生，inbox 会记录普通的 `agent/inbox/spliced` 取消，之后的领取无法再看到该 id。如果领取先发生，或者该 id 在在线 child 上已经取消或未知，取消会返回 `false`，且绝不打断活跃轮次。

## 面向模型的投影

根 `@deepseek-ai/dsh-tool-subagent-control` 插件会在 `send_message` 与 `interrupt_agent` 旁注册 `list_pending_messages` 和 `cancel_pending_message`。列表要求直接 `subagent_id`；可选的快照相对 `offset` 与 `limit` 字段默认分别为 0 和 20，limit 上限为 100。每行暴露稳定消息 id，以及最多 160 个 Unicode 码点的单行预览；非文本块只贡献类型标记。结果还会报告快照总数，并在仍有下一页时给出下一 offset。

取消要求同一直接 `subagent_id` 和一个已列出的 `message_id`，然后只返回 `{ cancelled: boolean }`。两个工具的描述都会说明驻留直接 parent 限制、排除的消息类别、领取竞争，以及不会中断当前轮次。offset 与成员关系只属于一次快照，因此发生任何变更后，调用方都要重新列出。

## 持久性与暂缓范围

成功取消会复用 Agent inbox 记录到日志的 canceled-splice 词汇；它不会增加会话事件、队列 carrier、协议字段、SDK 操作、Task 或结果 promise。进程内快照本身不持久化。Activation 消失后若要恢复或控制已接受但尚未领取的工作，需要持久化邮箱与跨进程所有权协议。

待处理 follow-up 保留 inbox 唯一的 FIFO 顺序。重排、移到最前、优先级与替换操作仍然不存在。它们需要分别决定来源归属、领取竞争、可观察顺序，以及替换是保留还是创建 `MessageId`；列表与取消均不隐含这些行为。

## 验证

服务覆盖固定确切在线直接 parent 权限、来源过滤、FIFO 身份、取消日志、错误 parent 与陈旧 parent 拒绝、dispose 与非驻留状态在不冷恢复时报告不可用、取消先发生时排除后续领取，以及领取先发生时返回 `false` 且不调用 `Agent.cancel()`。工具覆盖使用真实组合的 Agent、继续执行管理器、持久化与工具流水线，固定有界预览、分页、重复取消、持久化取消证据，以及被取消内容不会进入模型历史。组装后的无密钥应用 transcript 固定面向模型的 schema 与结果。

## 曾考虑的替代方案

**暴露整个 child inbox。** 初始输入、child 本地上下文、内部通知以及其他来源的消息具有不同所有者与权限。把条件限制为确切 parent 的 coordinator relay，可以避免队列工具成为通用 inbox 检查能力。

**在列表或取消前冷恢复。** 恢复会重建已持久化的待处理行，并可能立即将其准入，使读取或取消尝试变成执行。反过来，缺少持久化行也不能证明已接受的工作没有在 flush 前丢失。如实的非驻留控制需要邮箱新鲜度、跨进程租约和领取暂停，而不是隐式恢复。

**维护第二条管理器队列。** 管理器拥有的队列可以提供更丰富的变更，但会与 Agent inbox 争夺执行顺序，并推翻单 inbox 决策。本控制直接读取并变更权威 inbox。

**同时添加重排、优先级、替换或活跃轮次取消。** 这些操作会改变执行策略或当前工作，而不是撤销一条未领取消息。保持它们缺席，可让按 `MessageId` 取消只构成一次原子领取竞争，并让当前轮次控制继续归 `interrupt_agent` 所有。

## 影响

确切在线直接 parent 可以在陈旧的排队指令开始前纠正它们，并获得稳定身份、有界模型输出和记录到日志的取消证据。child 保留一条 FIFO，活跃工作与无关消息不受影响，陈旧发现结果也无法授予权限。

该能力对冷 child 或正在关闭的 child 特意保持不可用，也不会为进程崩溃后的已接受工作提供稳定控制点。它不提供重排、优先级、替换、已读回执、逐消息结果或跨进程协调。这些代价保留了如实状态报告，并避免把队列权限扩大到具体直接 parent 消费方之外。
