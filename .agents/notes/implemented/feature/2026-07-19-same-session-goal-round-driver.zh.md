# Agent Note: 同会话 Goal Round 驱动器

Status: implemented

[English](2026-07-19-same-session-goal-round-driver.md) | 中文

## 问题

目标领域可以保留目标，模型可见工具也可以变更其生命周期，但两者都不应决定下一个模型轮次何时开始。继续执行驱动器必须把活跃目标状态桥接到普通 agent loop（智能体循环），同时不能向 `dsh-agent-loop` 添加目标专用分支、创建第二段对话，也不能把每个人类轮次都视为自主迭代。

这层连接还承担并发与持久性义务。人类输入、取消、目标编辑、持久化失败、会话重启、插件卸载以及下游提示词策略都可能与待处理的继续执行发生竞争。简单的 `goal/changed -> agent.followup()` 监听器可能接纳陈旧工作、与人类提示词同时运行、超出上限消耗资源，或在回放后未经新授权自行重启。

父 agent 还可能在已接受的 subagent 激活仍存活时进入 idle。[Discussion #4715](https://github.com/deepseek-ai/deepseek-harness/discussions/4715) 记录了由此产生的 Goal Round 忙循环。一次性 subagent 在该激活外围还有一个归 Jobs 所有的 envelope（生命周期外壳），因此本决策也会观察这一小段范围。[Discussion #4664](https://github.com/deepseek-ai/deepseek-harness/discussions/4664) 仍是任意分离式 Job 的独立对应问题。

## 决策

位于 `packages/goal/goal-round-driver/` 的 `@deepseek-ai/dsh-goal-round-driver` 是构建在 `ctx.goals`、公共 `Agent` 接口和持久会话事件之上的策略插件。它不导入具体 agent-loop 实现。它以每个实时 `Agent` 的确切对象身份为单位维护进程内调度状态，并且最多预留一个自动 Goal Round。

层次关系为目标（Goal）→ Goal Round → 轮次（Turn）→ 步骤（Step）。Goal Round 是外层继续执行策略的一次迭代；它会成为一个归属于目标的会话轮次，而该轮次可以包含任意数量的普通模型或工具步骤。同一会话中的人类轮次不是 Goal Round，也绝不会增加 `roundsStarted`。

该插件没有配置项。`maxGoalRounds` 由 `dsh-goal` 解析并持久化；「相同阻塞条件」的门槛由 `dsh-tool-goal` 解析并写入提示词。若驱动器重复声明这些可调值，一个策略就会出现多个所有者。

### 预留与接纳

当 agent 空闲、没有竞争中的排队工作，且当前目标为 `active` 加 `armed` 时，驱动器会先将待处理的目标变更持久化到检查点，并在等待完成后重新校验所有条件。若 `roundsStarted` 已等于 `maxGoalRounds`，它会记录代码为 `round-limit` 的 `blocked`；否则，它会先预留精确身份 `{ goalId, revision, round: roundsStarted + 1 }` 和完整渲染提示词，再以 `GoalMessageSource` 调用 `Agent.followup()`。提示词用 JSON 引号编码目标描述，使多行或类似标签的文本在熟悉框架中仍是无歧义的数据值。

`agent/pre-step` waterfall（瀑布式事件）是异步进入栅栏。Round 编号为正数的目标来源只有在完全匹配驱动器待处理的身份和内容、实时目标仍具有相同 id 与修订号、激活态仍为 armed，并且该 Round 仍是下一个编号时才会进入。插件在委托下游监听器前检查一次，在下游返回后再检查一次。第二次检查防止异步监听器编辑或暂停目标后，旧提示词仍会进入。通用同步 `agent/step-admission` 接缝会在 waterfall 的最终 Promise continuation 之后、`step/start` 之前再次检查同一预留，并且从检查到提交之间不会执行 await。

只有最终产生的 `user/message` 才是已进入的 Goal Round，并推进目标折叠。陈旧预留会关闭一个被阻塞的零步骤轮次；驱动器会把它标记为陈旧，不计入 Round 数。若下游策略拒绝并非由陈旧状态导致，目标会进入 blocked，而不会绕过该策略自动重试。

### 人类工作与修订竞争

预留的 `MessageId` 会区分驱动器自己的完整记录与其他所有提示词。预留之前已经排队的普通工作会阻止调度；自动提示词待处理时进入的普通工作会使该预留陈旧，因此混合的已领取批次会拒绝自动提案。Goal Round 进入后到达的普通工作会保留在队列中，成为下一个独立轮次；只有 agent 再次空闲后才重新考虑继续执行。

目标在 Round 内发生变更时会推进持久修订号。旧修订的结算不得覆盖该变更。驱动器会丢弃旧尝试的结果、读取新投影，并且只在新修订仍为 active 与 armed 时继续。因此，模型记录的完成、暂停、阻塞和编辑相对于物理轮次稍后的关闭原因具有最终权威。

### 委派子 agent 的竞态

每个确切的实时父 `Agent` 都拥有一组按 `SubagentRunId` 索引、已观察到的 subagent 激活 epoch。父作用域中的 `subagent/start` 会在任一 epoch 仍活跃时阻止预留。持久化等待之后、`agent/pre-step` 瀑布两侧以及最终同步 `agent/step-admission` 边界都会重新检查同一条件。这同时封闭了普通异步 listener 竞态，以及 waterfall 后决策与持久步骤提交之间的 Promise microtask 落点窗口。

仅靠激活 epoch 无法覆盖一次性任务的完整所有权窗口。当异步提供方仍在启动时，`kind: 'subagent'` Job 已处于 `running`；`settleRun()` 等待 `run.dispose()` 时，它仍处于 `running` 或 `stopping`。因此，在可选 Jobs 服务存在时，驱动器也会以该外壳设置防护，但只接受 `ownerSession` 与父 agent 完全匹配的 Job。就绪检查、`agent/pre-step` 两侧以及最终 step admission 都会重新读取实时 registry（注册表），所以即使 Jobs 晚于驱动器热加载，也能覆盖启动前、检查点期间与 dispose 期间的竞态。

`subagent/end` 只移除与其匹配的 epoch，绝不会请求驱动器执行，因为一次性生命周期事件可能先于资源结算发布。可继续 subagent 的结算流程与前台调用方已分别拥有父级唤醒。对于 Jobs，只有最后一个属于确切 owner 的 subagent Job 从活跃转为非活跃时，才会调度一次延迟且合并后的执行。延迟让默认完成交付先排入父级通知；quiet 交付则把已注入的通知留给 goal 唤醒一并消费。重复与未知终止事件、无 owner 或非 subagent Job、无关父 agent，以及来自已退出 `Agent` 生命周期的迟到事件都不起作用。已结算的可继续子 agent 也不会仅因其会话仍可发现而阻塞父 agent。

### 结算

驱动器按下表分类一个已经关闭、归属于目标的轮次：

| 轮次结果 | 动作 |
|---|---|
| 持久化的 `completed` | 目标仍 active/armed 且未到上限时继续 |
| 取消已预留/接纳的 Goal Round，或该 Round 产生 `aborted` 结果 | 暂停并解除激活 |
| 代码为 `RATE_LIMIT` 或 `QUOTA` 的 `error` | 以 `usage-limited` 代码阻塞 |
| 其他 `error` | 以 `turn-error` 代码阻塞 |
| `max-tokens` | 以 `max-tokens` 代码阻塞 |
| 持久化检查点失败 | 解除激活，但不改变持久化阶段 |
| `disposed` 或 `interrupted` | 解除激活 |
| 插件新增的未知结果 | 阻塞并等待检查 |

异常结果都不会请求自动重试。之后的人类提示词可以用任何语言要求继续；模型读取已停止目标并调用目标工具的 resume 动作，记录新修订并重新激活继续执行。

### 持久性与取消约定

每次 `goal/changed` 通知都会产生一个检查点义务。驱动器在预留工作前等待 `ctx.sessions.flush(session)`，随后检查是否出现了更新的变更、agent 生命周期变化或竞争提示词。轮次结束时的 flush 失败会在 `turn/end` 之后通过现有 `agent/error` 通知报告；即使并发的一次性注入已追加后续轮次，驱动器仍会找到对应的同一个已关闭轮次，把失败关联到对应的同一次尝试，并在下一次空闲决策前解除激活。

广义取消会清除待处理的收件箱工作，并中止活跃的循环阶段。目标驱动器通过收件箱领取／丢弃事件和持久化的 aborted 轮次结束事件来跟踪预留消息。由于轮次现在会在首次领取前打开，取消可以关闭已领取的零步骤尝试；驱动器会把该尝试标记为已取消，并让随后的空闲边沿暂停目标，与已接纳尝试的处理方式相同。没有匹配目标尝试的取消只会移除进程内激活态。若暂停变更抛错，驱动器会回退到解除激活，避免已取消的自动工作重新启动。

`Agent.cancel()` 仍是唯一的公共广义取消动词。若消费方依赖这些顺序，实现该接口的自定义 `Agent` 必须遵守收件箱、轮次结束、状态与完全停稳的顺序。

### 进程生命周期

`GoalService.disarm(agent)` 只移除进程内激活态。它不写会话事件、不改变修订号，也不发出目标变更。驱动器在加载现有 agent、持久性存在不确定性以及卸载前调用该方法；之后的 `resume` 才是模型可见的持久激活边沿。

驱动器的事件监听器和完全停稳后关闭的流程嵌套在同一个有序 Cordis effect 中。Cordis 会并发卸载同级 effect；若监听器和清理分别注册，异步 disposer 仍在排空时提示词栅栏就可能已被移除。组合 effect 会先关闭接纳、解除目标激活、取消已接纳尝试，并等待 agent 与驱动器都完全停稳；之后才注销监听器。Agent 作用域的准入在正常的 `PENDING`、`LOADING` 与 `ACTIVE` 创建状态保持开放，在 `FAILED`、`UNLOADING` 与 `DISPOSED` 时关闭，因此 owner cleanup 不会把最后一次 Job 结算通知转化为新一轮。

紧邻插件开始卸载前，收件箱接纳可能赢得微任务竞争。在这种情况下，轮次甚至首个请求都可能已经开始，且该 Round 仍会持久化计入额度；卸载一旦开始，取消就会中止它，不会再调度后续回合，目标保持 active 但 disarmed。若假装已经观测到的接纳从未发生，就会破坏回放计数。

## 测试

单元测试使用真实 agent loop、会话服务、subagent 生命周期发布器、本地 Jobs registry 与 Jobs 完成控制器，只对模型编写脚本。覆盖内容包括精确连续接纳和上限执行、加载与恢复的惰性、所有结果分类、限流、请求错误、最大 token、下游提示词否决、接纳前与执行中取消、无关人类工作取消、暂停失败回退、人类输入排序、排队时与下游修订竞争、伪造目标来源、变更与轮次检查点失败（包括后续一次性注入）、父作用域 subagent 重叠、重复和未知终止事件、进入 idle 前、检查点期间、pre-step 期间与 waterfall 后的启动竞态、已退出父实例的替代生命周期、缓慢的异步提供方启动、延迟 dispose、处于 stopping 的 Job、默认与 quiet 完成交付、无 owner 的 subagent 类型 Job、终止 Job 通知期间的 owner teardown、没有 Jobs 时的运行、调度器与自定义 agent 失败、会话启动重置、精确生命周期退出，以及排队中和运行中的插件卸载。驱动器源码达到逐文件 100% 语句、分支、函数和行覆盖率。

一个聚焦的无密钥 Loader/app-process 回归测试会通过 `cordis.yml` 挂载发布版 automation spine、goal 驱动器、subagent 工具、本地 Jobs registry、ToolJobs 完成交付、JSONL 持久化、检查点策略以及脚本化 adapter/provider。彼此独立的启动、结果和 dispose 延迟证明：已 armed 的 goal 绝不会与其活跃子任务并行发起请求，并且只会在子任务 dispose 后精确唤醒一次。同一测试会分别针对源码解析与已构建包解析运行。

无密钥 ACP（Agent Client Protocol）快照通过 `cordis.yml` 挂载已发布的自动化应用，以及真实目标领域、目标工具、目标驱动器、agent loop、持久化和回放适配器。一个源自人类的轮次创建并检查一个包含两个 Round 的目标；第一个自动轮次正常停止，ACP 随后取消刻意停滞的第二个 Round 并记录持久暂停。规范化的协议层 transcript（文本记录）和外部 JSONL 断言证明只有一个会话、Round 来源依次为 `1, 2`、生命周期变更与回放计数精确，并且没有把 `echo-agent` 当作应用替身。

核心取消测试固定通知顺序与隔离：只有有效取消才会通知；观察者可以在清空收件箱前排入替代工作；抛错不能阻止后续观察者；空闲调用不会发出事件。

## 考虑过的替代方案

- **在 `dsh-agent-loop` 内添加目标循环**——不予采纳，因为公共队列、提示词、会话、取消和状态约定已经足够，具体循环分支还会赋予某种策略特权。
- **使用 `agent/turn-continuation` 把每个 Round 变成另一个步骤**——不予采纳，因为 Goal Round 是外层策略迭代，必须拥有自己的持久用户提示词、轮次边界、Round 计数和失败结算。
- **持久化待处理预留**——不予采纳，因为崩溃无法证明进程内队列已经达到接纳点；只有持久 `user/message` 才计入 Round。
- **自动重试提供方或持久化错误**——不予采纳，因为重试会消耗资源，需要显式授权；停止阶段与之后的人类恢复更简单，也可观察。
- **每个 Round 都 fork 对话历史或生成新 agent**——本包不采用，因为此目标明确属于同会话工作。新 agent 的 Ralph 执行仍是基于 subagent 与工作流原语的独立工作流插件。
- **把每个会话轮次当作 Round 计数**——不予采纳，因为人类澄清和无关工作共享会话，但不共享自动工作预算。
- **把所有后台 Job 都视为 subagent 激活**——不予采纳，因为任意 Job 不一定会阻塞 goal。已采纳的小范围集成会直接读取 Jobs 生命周期，并且只识别属于确切 owner 的 `kind: 'subagent'` 外壳；通用 Job 仍属于 Discussion #4664 的独立范围。

## 后果

- 目标继续执行仍是可移除插件。具体循环保持策略中立，只暴露通用生命周期接缝，包括「取消前观察」通知与最终同步 step-admission 检查。
- 回放可以从精确目标来源和提示词重建每个已接纳 Round；被拒绝的预留不会产生虚假的预算消耗。
- 人类消息和生命周期变更可以在有文档约束的竞争中胜出，而不破坏修订号或计数器。
- goal 续行会等待已观察到、属于确切父 agent 的 subagent 激活 epoch，以及属于确切 owner 的一次性 subagent Job 完成结算，同时不会被无 owner、无关、通用或已结算的工作阻塞。
- 恢复和 fork 会一直保持惰性，直到人类的语义意图促使模型记录 resume 变更。
- 保守的失败映射可能要求在暂时性错误后手动继续，但绝不会隐藏自动重试。

## 已知限制与暂缓事项

- 完成证据和阻塞条件的语义等价性仍由模型判断。独立评估器、完成证书或由验证器驱动的停止策略延期到独立策略插件。
- 本包不提供 Ralph 风格的新 agent 尝试、上下文重置、跨 Round 评估反馈或工作流级并行；它们属于独立的 Ralph 工作流工具。
- 任意分离式 Job 不会阻止 goal 续行。此处只耦合一次性 subagent Job 外壳；通用的 Jobs 感知策略仍延期到 Discussion #4664。
- Cordis 卸载异步开始。已经被收件箱接受的条目可能先进入一个计入额度的 Round 并启动一个请求，之后卸载取消才生效；关闭排空会阻止所有后续 Round。
- `maxGoalRounds` 只是已接纳 Round 的上限。token、费用、挂钟时间和提供方使用预算需要独立策略。
- 自定义 `Agent` 实现必须产生文档规定的会话事件、状态边沿、取消通知和完全停稳语义；仅凭 TypeScript 结构兼容无法验证运行时顺序。
