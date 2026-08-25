# Agent Note: 浏览器翻译避开对话正文 DOM

Status: implemented

[English](2026-08-25-browser-translation-conversation-guard.md) | 中文

## 问题

Chrome 的内置页面翻译功能会改写应用代码下方已渲染的文本节点。在 [Discussion #3658](https://github.com/deepseek-ai/deepseek-harness/discussions/3658) 中，对实时对话进行翻译可能让 composer 文本不可见，还会替换 React 随后尝试移除的节点，最终让协调过程因 `NotFoundError` 结束。

常驻的 `ConversationRoot` 拥有一个同时包含会话消息视图与 composer 的滚动正文。与它同级的会话页眉位于该正文之外。各个消息与 composer 渲染器都是可扩展的 slot 贡献，因此它们无法构成一份稳定且完整的翻译目标列表。

## 决策

`ConversationRoot` 在 `[data-conversation-scroll]` 上同时添加 `translate="no"` 和字面量 `notranslate` 类。可继承的 HTML 属性与翻译器识别的类让常驻的消息与 composer 子树退出页面翻译，包括由 slot 贡献的后代节点。会话页眉与周围的应用外壳仍位于退出范围之外。

这些标记始终存在。客户端不会识别浏览器、观察翻译器变更，也不会在外部改写发生后修复 DOM 节点。

## 验证

skeleton 组件测试会断言滚动正文的所有者带有两个标记、包含组装后的消息视图与 textarea，并且外层对话根节点没有标记。完整 GUI 测试套件会执行同一套组装后的客户端组合，生产构建则确认该标记会随 Web bundle 一同发布。

## 备选方案

**标记 document 或应用根节点。** 被否决，因为这也会阻止翻译导航、设置以及已报告故障范围之外的其他 UI。

**只标记内置消息与输入组件。** 被否决，因为消息视图、composer 接管项及其后代可以通过 slot 加入。稳定的共同所有者无需在各渲染器之间复制浏览器策略，即可保护这些贡献。

**检测 Chrome 或翻译器变更。** 被否决，因为浏览器 identity 无法证明翻译是否启用，而 mutation observation 只能在外部参与者已经改动 React 所有的 DOM 后作出反应。

**只使用一种退出标记。** 被否决，因为 `translate="no"` 表达标准 HTML 意图，而 `notranslate` 则使用受影响翻译器所遵循的约定。把二者放在同一个所有者上仍然局部且声明式。

## 影响

页面翻译会保持对话消息与 composer UI 不变，以放弃这些内容的原地翻译换取 React 所有 DOM 的稳定性。其他应用区域仍可翻译。通过 portal 渲染到 `[data-conversation-scroll]` 之外的贡献不受保护，必须自行决定所有权。jsdom 覆盖会固定 DOM 约定，但不会执行 Chrome 翻译器，因此最初的 Chrome 复现仍是引擎层证据。
