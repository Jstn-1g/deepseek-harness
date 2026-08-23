# Agent Note: 持久工具展示转换器身份

Status: implemented

[English](2026-08-23-durable-tool-presenter-identity.md) | 中文

## 问题

工具展示原本只附着在 `ToolDefinition` 上，回放则根据日志中的工具名称和读取时可用的作用域解析该定义。这不是持久身份。agent 作用域工具运行时可以遮蔽 standing preset 中的同名工具；agent 作用域 dispose 后，冷历史读取会看到 standing 工具。因此，同一条 `tool/call` 可能在实时阶段通过一个展示转换器渲染，冷回放时却通过另一个同名展示转换器渲染。这比通用回退更糟，因为 UI 会用错误工具的语义自信地描述已经执行的工作。

把作用域定义或其回调移入缓存同样不正确：冷会话没有可拥有它们的实时 agent 作用域；插件卸载和 HMR 仍需要明确生命周期；仅靠编译期类型断言提供类型的回调还可能收到不再满足其假设的旧日志参数。

## 决策

`dsh-tools` 新增一条可选的持久展示路径：

- `ToolPresenterId` 是由拥有方选择字符串的带品牌类型。`ToolPresenter` 只包含纯 `presentCall` / `presentResult` 回放回调。
- `ctx.tools.registerPresenter(id, presenter)` 拥有一张独立于工具名称作用域层的进程全局展示转换器表。从作用域上下文注册会失败，重复 id 会失败，调用 fiber 拥有精确 disposer。插入和 dispose 都发出 `tools/change`，因此回放消费方通过注册表现有的变更信号失效缓存。
- `defineToolPresenter(parameters, presenter)` 编译与 `defineTool` 相同的参数 schema 词汇，推导回调参数类型，并软校验每次回放参数。违规时返回 `undefined`，不会调用类型化回调。
- `ToolDefinition.presenterId` 让定义选择持久身份。它不能与内联展示回调并用；如果引用的展示转换器尚不存在，注册会失败。因此，展示转换器由无作用域宿主平面插件注册；作用域定义只引用它。
- agent loop 把所选 id 作为无品牌字符串写入现有 `tool/call` 数据对象。`tool/result` 不变，因为其 `callId` 已经与调用配对。
- loop 首先要求由 symbol 定位的 runtime scheduler 同步捕获精确的可见 `ToolDefinition` 对象及其展示转换器身份，然后追加 `tool/call`，再把这个不透明 start 交回有序 prepare。同步 session observer、异步等待的 pre-policy hook 或 around/post hook 都可能 dispose 或替换该名称，但 dispatch 以及每个依赖定义的结果规范化阶段都要求捕获的对象仍是当前解析结果。同名替换对象绝不会在较早 id 下执行，也不会提供 `output.render` / `presentationMeta`；调用会改为以 `UNKNOWN_TOOL` 失败。原定义的 `finalizeContent` 仍会在参数 materialization 前被快照，并可整形这次失败，从而保留其既有的末端错误契约。
- ApiProxy 只通过精确的进程全局 id 解析带键事件。未知带键 id 产生通用回退，绝不尝试当前同名定义。较旧的无键事件保留原有作用域／名称行为；如果当前定义带键，该旧式查找会委托给其已注册展示转换器。

这条路径是可选的。现有内联展示转换器和旧日志保持无键，而可能被遮蔽或卸载的插件可以选择稳定回放语义，无需把渲染意图联合类型本身变成持久数据。稳定 id 对展示转换器的参数与视图语义进行版本化：不兼容契约变更应铸造新 id，而不是重新解释旧调用。

## 兼容性与格式版本

`presenterId` 存储在现有事件数据 JSON 内，因此 SQLite 表布局及其 `SCHEMA_VERSION` 都不变。

仓库结束 v0 阶段后，这种事件语义形状变更需要递增 `SESSION_FORMAT_VERSION`：旧读取器可以接受事件、忽略未知字段，并悄然通过错误的同名展示转换器回放。这是读取器不兼容，而非无害的可选元数据。本实现仍保留 `SESSION_FORMAT_VERSION = 0`，因为仓库明确的预发布政策把当前会话词汇固定在 v0，在首个正式发布前拒绝非当前存储形状且不承诺兼容性。不得把这个固定 v0 的例外复制到 v0 之后的变更中。

## 验证

聚焦的注册表测试覆盖类型化软校验、进程全局注册与 dispose、重复和作用域注册拒绝、`tools/change`、未知引用，以及带键与内联回调互斥。agent-loop 回归测试证明：带品牌 id 会作为原始字符串持久化；同步 `tool/call` observer 即使换入携带相同展示转换器 id 的另一个对象，也无法替换已捕获定义；通过合成结果跳过的已中止调用仍保留捕获的展示转换器。runtime 回归测试覆盖 start 时未知、异步等待的 pre-execute 替换、权威 policy 拒绝、`next()` 后的 around-wrapper 替换、wrapper 编写的成功结果规范化、post-policy 值替换、执行 getter 单次读取，以及在拥有 finalizer 的错误边界内抛错的参数 getter。ApiProxy 回归测试证明：agent 作用域的同名遮蔽工具在实时阶段及其作用域 dispose 后渲染一致；未知带键 id 绝不按名称回退；无键旧记录仍沿用作用域／名称解析。仅用于测试的 Python 可执行 SDK 与 TypeScript JSON-RPC SDK 场景会选择持久字段：Python 直接调用动态注册的带键工具并通过第二次不更新快照的回放；TypeScript 则在不改变面向模型 schema 的情况下遮蔽持久 Bash，并固定全部三次 Bash 调用上的 id。受影响包会一起通过类型检查。

## 备选方案

### 直接持久化 `ToolCallView` / `ToolResultView`

这会把当前 UI 联合类型变成持久会话词汇，在每份日志中重复纯投影，并在卡片形状演进时要求事件迁移。持久化小型语义身份可让拥有方自行对投影代码版本化，并在实现缺失时安全降级为通用展示。

### 通过 standing preset 或工具名称解析

standing 层无法区分多个 agent 作用域的同名遮蔽工具；本缺陷的根源正是名称标识能力槽位，而不是产生某次调用的实现。原始作用域消失后，增加更多作用域启发式仍然只是在猜测。

### 把展示转换器保存在作用域注册中并保留已 dispose 的层

保留 agent 作用域会让回放变成生命周期泄漏，并使插件卸载／HMR 的所有权不明确。这些回调是纯进程级投影代码；只有工具定义属于作用域能力层。

### 带键 id 未知时按名称回退

这会重现本变更要消除的静默误述。通用卡片虽然信息不完整，但内容真实；同名卡片可能很精致，却是错误的。

## 后果

- 选择此路径的插件必须先从无作用域宿主上下文挂载展示转换器，再挂载任何带键工具定义；只要其日志可能被读取，就必须在同一 id 下保持兼容语义。
- 作用域工具注册、限制和遮蔽保留原有执行语义。只有带键事件的展示查找绕过这些层。
- 移除或禁用展示转换器会使其带键历史调用降级为通用卡片，而不会借用另一个工具的 UI。
- 旧的无键记录仍是尽力而为的作用域／名称回放；它们无法恢复从未记录的身份。
- 没有任何已交付工具选择此路径，因此已交付／默认的面向模型 schema 和生成的 Code Mode SDK 保持不变。仅用于测试的 Python 可执行 SDK 与 TypeScript JSON-RPC SDK 场景选择此路径，只为固定持久事件字段。
