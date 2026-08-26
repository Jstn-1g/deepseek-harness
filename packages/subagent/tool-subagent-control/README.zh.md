# @deepseek-ai/dsh-tool-subagent-control

[English](README.md) | 中文

可选的全局具名 `send_message`、`list_pending_messages`、`cancel_pending_message`、`interrupt_agent` 与 `list_agents` 工具是 `ctx.subagents` 之上的轻量适配器。绑定提供方的 `@deepseek-ai/dsh-tool-subagent` 实例会为每种传输注册不同的委派工具；这个单独加载的包只注册一次共享控制工具，因此多个委派工具绝不会重复注册全局控制工具。根插件注册投递、待处理消息控制与中断，且只要求 `subagents`；可单独加载的 `./list-agents` 插件注册 `list_agents`，并将 `subagents` 与 `agents` 声明为加载时依赖。其目录读取在调用时还要求会话存储与投影注册表，但不要求任何查询服务。部署可保留根插件工具并省略 agent 列表工具。是否加载这些工具不会决定委派工具是否启动可继续工作。这些工具只负责父到子的方向；单独安装的 [`@deepseek-ai/dsh-tool-subagent-report`](../tool-subagent-report/README.zh.md) 负责子到父的方向。

本工具不执行生命周期路由：驻留与冷恢复归 subagent 服务所有。它将 `exec.agent` 作为授权投递的确切在线父级传入，并把每条消息的来源记录为 `{ kind: 'coordinator', form: 'relay', senderSessionId: parent.id }`；服务会保留该来源，但绝不将其视为权限。每条消息都会通过 `Agent.followup()` 成为 subagent 的下一个 FIFO 轮次：如果子 agent（智能体）仍在工作，该消息会等待其当前轮次结束，因此无法重定向已经在进行的工作。本工具会转发其执行信号，该信号只在 inbox 接受之前掌管准入；之后取消信号不会撤销已接受的消息。本次调用不会返回子 agent 的回复；通过该 id 查看其 transcript（文本记录），才是了解它完成了哪些工作的真源。拥有 `report` 的子 agent 会自行把内容作为一条单独的父级消息发回。投递失败会变为出错的工具结果，并明确说明消息未送达。

`list_pending_messages(subagent_id, offset?, limit?)` 只会快照由确切在线直接父级通过 `send_message` 发给驻留可继续 child、且尚未领取的 follow-up。它会排除初始任务、活跃轮次、child 本地输入、注入上下文、内部通知以及来自其他来源的消息。结果保持 FIFO 顺序并使用稳定 `MessageId`，预览上限为 160 个 Unicode 码点，默认返回 20 行，每页最多 100 行。分页相对于该次快照；发生任何变更后都要重新列出。不驻留或正在关闭的 child 会报告不可用，而非空队列；检查绝不会冷恢复该 child。

`cancel_pending_message(subagent_id, message_id)` 只会在某条已列出的父级 follow-up 仍未被领取、仍位于同一驻留 child 的 next-turn inbox 时将其移除。取消会记录 inbox 的持久化 canceled splice，且不会中断活跃轮次。如果领取先发生，或者该 id 在在线 child 上已取消或未知，工具会返回 `cancelled: false`；不驻留的 child 仍报告不可用，而不会被说成「不再待处理」。两个待处理消息工具都不能重排、设置优先级、替换或暴露不受上限约束的消息内容。

`interrupt_agent(agent_id)` 将 `exec.agent` 作为 `ctx.subagents.interrupt()` 的确切在线 ancestor 授权传入：目标可以是直接 child 或更深的后代，由服务——而不是本工具——依据目标 Activation 记录的 lineage 校验调用方。只有目标的当前轮次会停止（`keepInbox`）：已排队的消息保持暂停直到之后的 `send_message`，已发布的后代继续运行，child 也仍可接受后续消息。调用在停止请求被接受后立即返回，不等待目标完全停稳；目标不存在或已结算是被接受的 no-op，而 self、sibling、陈旧与非 ancestor 调用方会成为出错结果。

`list_agents` 接受一个可选的 `scope` 参数，会从调用它的 agent 推导根 id，并且不使用 cursor，将服务目录投影为可继续 child。默认的 `children` scope 读取 `ctx.subagents.listChildren()`；`descendants` 读取 `ctx.subagents.listDescendants()`，其单份语料的遍历会穿过普通会话与一次性 child，并按稳定 pre-order 以 `parent=<id> depth=<n>` 渲染保留下来的条目。`parent` 注释是持久化直接 parent 会话 id，可能指向输出中省略的普通会话。对于调用本工具的 agent，只有 depth-1 child 条目可作为 `send_message` 候选；更深的 child 条目只能作为 `interrupt_agent` 候选。状态来自在线 Agent 注册表：`running`（driver 活跃）、`idle`（驻留但处于轮次之间，可能在等待它启动的 agent）或 `ready`（仅存于存储，表示可恢复而非终态）。服务结果还包含由会话支撑的一次性 subagent，以供 UI 等消费方使用；但这些条目无法接受 `send_message`，因此会从这个模型工具中排除。diagnostic 仍然可见，并在 descendants scope 中带有位置。持久化身份和模式来自每个子 agent 的描述符，消息送达时的鉴权和 Activation 所有权检查仍归服务负责。

## 模型体验

### 工具 schema

#### 模型看到的内容

已生成的 [schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-subagent-control)：`send_message` 包含 `subagent_id` 和 `message`；`list_pending_messages` 包含 `subagent_id` 以及可选的 `offset` 与 `limit`；`cancel_pending_message` 包含 `subagent_id` 和一项已列出的 `message_id`；`interrupt_agent` 包含 `agent_id`；`list_agents` 包含可选的 `scope` 枚举。它们的描述会说明后续轮次投递规则、在线直接父级限制、领取与取消的竞争，以及只中断当前轮次的行为。

#### Token 影响

每个父级请求支付固定的 schema 成本。

#### KV Cache 影响

前缀保持稳定；schema 不会在运行时改变。

### 中断结果

#### 模型看到的内容

接受时返回 `interrupt requested for agent <agent_id>`。未授权的调用方——self、sibling、陈旧或非 ancestor——会成为指明拒绝原因的出错结果；目标不存在或已结算仍渲染接受行。

#### Token 影响

每次调用产生一条简短确认消息；被中断轮次的中止只在 child 自己的 transcript 中可见。

#### KV Cache 影响

仅追加；每个结果都位于可复用请求前缀之后。

### 投递结果

#### 模型看到的内容

接受时返回 `message queued as the next turn for subagent <subagent_id>`；规范输出携带被接受的 `messageId`。失败，包括未授权或未知的子 agent、缺少描述符而无法恢复的子 agent，或准入被拒绝，都会成为出错的结果，其消息说明该消息未送达。

#### Token 影响

每次调用产生一条简短确认消息；子 agent 的响应绝不会通过本次调用返回。单独授予的 `report` 可以把选定内容追加到父级历史中。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 待处理消息结果

#### 模型看到的内容

`list_pending_messages` 为每条返回消息渲染一行 `<messageId> — <preview>`，随后给出总数和可能存在的下一 offset；空页渲染 `(no messages at offset <offset>; total: <n>)`。`cancel_pending_message` 会区分 `cancelled pending message <message_id> for subagent <subagent_id>`，以及在线 child 未命中时的 `message <message_id> was no longer pending for subagent <subagent_id>`。权限、驻留与分页校验失败会成为出错结果。

#### Token 影响

列表受请求页限制：默认 20 行、最多 100 行，每条预览最多 160 个 Unicode 码点。取消只返回一条简短确认。

#### KV Cache 影响

仅追加；每个结果都位于可复用请求前缀之后。

### 列表结果

#### 模型看到的内容

按稳定目录顺序，每个可继续 child 占一行：渲染为 `<id> [<status>] — <label>`（`running` 表示 driver 活跃，`idle` 表示驻留但处于轮次之间，`ready` 表示仅存于存储；可恢复而非终态，也不表示有结果等待收集——处于该状态的直接 child 可通过 `send_message` 恢复），另为无法读取的候选项渲染 `<id> [diagnostic: <reason>]`（`corrupt`、`unsupported` 或 `unavailable`）。`descendants` scope 会在每行 label 破折号之前插入 ` parent=<id> depth=<n>`，按 pre-order 排列。一次性 child 会被有意排除；`(no subagents)` 表示投影后没有留下可继续 child 或 diagnostic。诊断信息绝不会暴露描述符内容。

#### Token 影响

随所列可继续 child 数量线性增长——`descendants` scope 下为整棵树；没有 cursor 或上限，因此长期存活且有许多持久化 child 的 parent 每次调用都会承担完整列表成本。

#### KV Cache 影响

仅追加；每个结果都位于可复用请求前缀之后。

## 已知限制与暂缓事项

- **已排队的消息没有独立结果**：接受时只返回其 inbox `messageId`；subagent 的工作会落入持久化子 agent 会话，绝不会通过本工具收集。获得 `report` 的子 agent 可以单独发回选定内容，但该消息不是本次调用的结果。
- **不对当前轮次进行 steering（中途引导）**：每条消息都会开启后续 FIFO 轮次，因此在子 agent 工作时发送的消息只会在其当前轮次结束后运行，无法将其重定向。
- **待处理消息控制只适用于驻留 child 与直接父级**：它不能检查或取消不驻留 child 的 inbox，绝不为检查执行冷恢复，也不接受 ancestor 或 host-user 权限。恢复可能立即准入回放的待处理行，而缺少持久化行也不能证明已接受工作没有在 flush 前丢失；非驻留控制需要邮箱新鲜度、跨进程租约与领取暂停。
- **待处理消息不支持重排、优先级或替换**：这些操作会改变 inbox 唯一的 FIFO 执行顺序，并且需要为领取竞争与来源归属单独定义语义。
- **待处理消息分页是快照**：已列出的消息可能在取消前被领取，并发发送或取消也可能移动后续快照相对 offset。发生变更后应重新列出。
- **Agent 列表是快照，而非投递承诺**：它可能与发布、dispose（资源释放）或后续消息发生竞态，另一个进程也可能激活当前进程报告为 `ready` 的 child；跨进程准确性需要共享租约。`interrupt_agent` 自己执行权威的在线 lineage 检查，因此陈旧的发现结果不会授予权限。
- **Agent 列表没有分页或删除**：系统返回完整且稳定排序的集合；只要 child 会话仍在持久化存储中，它就会继续出现在列表中，服务级上限或删除操作留待后续产品决策。
