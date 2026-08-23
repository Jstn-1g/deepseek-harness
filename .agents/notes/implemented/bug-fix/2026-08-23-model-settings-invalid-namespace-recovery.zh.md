# Agent Note：Models 在不激活设置的前提下诊断不可用的提供方设置

Status: implemented

[English](2026-08-23-model-settings-invalid-namespace-recovery.md) | 中文

## 问题

当已存分节无法提供服务、且不存在 last-good 值时，冷启动 settings 校验会按设计让整个 namespace 注册失败。pi-ai 插件先注册可配置提供方目录，再注册 settings，因此被拒绝的 `llm-pi-ai` 分节会留下仍可见的目录；该分节中的所有路由保持未激活，也不会产生 settings descriptor。

Models 页面会把这些目录条目与缺失的 descriptor 联接。已知提供方的「添加」操作会选中一个无法打开编辑器的目标；自定义提供方创建也会保持禁用，因为缺失的 schema 无法提供协议选项。页面没有解释或恢复指引，尽管文件型 settings provider 与全局 Settings 顶栏仍保留了不依赖具体 namespace 的文档打开操作。

## 决策

Models 联接会记录目录中每个非空、但没有对应 settings descriptor 的 `settingsNs`，并对多条路由引用的同一 namespace 去重。页面在警告中点名这些 namespace，并从已知提供方的「添加」目标中排除其路由；其他 namespace 仍可编辑。

警告使用 settings provider 既有的 `hasDocument` 事实。文件型 Host 会要求操作者使用全局的**打开配置文件**操作；其他 provider 会要求前往其设置来源处理。两种指引都要求修复或移除对应分节后重启，因为初始注册失败的 namespace 没有安装能够实时重试其所有者的 watcher。

任何无效值都不会被激活。settings 服务继续保持整分节的「静态状态下响亮失败」语义；对于混合协议提供方上的未知模型，pi-ai 仍要求显式 API；协议也不会传输任何原始已存值。

## 备选方案

**让所有目录行继续可添加。** 被否决，因为选择一个没有 descriptor 的 namespace 所属路由后，编辑器无法打开，只能回到同一组「添加」操作；页面提供的是一个无法完成的动作。

**从被拒绝的 namespace 中挽救有效的同级路由。** 被否决，因为这会改变有意采用的 settings 原子策略，并替所有跨字段校验失败静默选择按路由处理。

**暴露无效 descriptor，或添加面向未注册 namespace 的重置操作。** 本修复不采用，因为 settings 服务既不保留可由 schema 安全描述的无效 descriptor，也不保留校验诊断；缺少 schema 时传输原始视图还可能泄露本应被脱敏的字段。这需要独立的 settings API 与安全决策。

**在 Models 内再添加一个文档打开按钮。** 被否决，因为 Settings 外壳已经拥有一项显示于所有设置分节上方的全局操作。警告直接指向它，避免重复其状态与原生打开失败处理。

## 影响

无效的已存提供方分节继续保持未激活，并且仍需要操作者修正后重启。Models 能够区分这种状态与普通休眠路由，解释恢复路径，也不会再把受影响路由作为可写表单目标。文件型回环部署保留一键打开文档的路径；非文件型 provider 只能依据指引处理其拥有的设置来源。

真实 Loader 组装测试钉住冷启动状态，以及仍然存在的 `documentPath`／`prepareDocument` 事实。store 与组件测试钉住缺失 namespace 的去重、依文档能力变化的文案和「添加」目标过滤；Settings 外壳测试继续独立钉住不依赖已注册 namespace 的全局文档操作。
