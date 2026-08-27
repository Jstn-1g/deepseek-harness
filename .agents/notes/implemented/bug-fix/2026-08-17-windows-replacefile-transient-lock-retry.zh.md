# Agent Note: 重试 Windows 文件替换期间的瞬时锁冲突

Status: implemented

[English](2026-08-17-windows-replacefile-transient-lock-retry.md) | 中文

## 问题

`ReplaceFileW` 必须以删除权限和元数据访问权限打开目标文件与替换文件。防病毒扫描器、索引器和其他读取方可能短暂持有其中任一文件：未启用兼容共享时会产生 `ERROR_SHARING_VIOLATION`（32），存在未释放的字节范围锁时会产生 `ERROR_LOCK_VIOLATION`（33）。只尝试一次会把瞬时争用变成失败的 `writeText` 或 `editText` 操作，即使立即重试本可成功。

## 决策

`dsh-fs-local` 只对 Win32 错误 32 和 33 重试，并分别等待 25、50 和 100 毫秒。初始调用加三次重试的配置退避预算为 175 毫秒；事件循环负载可能使实际定时延迟更长。`replaceFileWin32` 会在每次原生调用失败后立即获取 `GetLastError`；该辅助函数会在首次尝试后报告不可重试的错误，耗尽的共享冲突或锁冲突会报告 Node 风格的 `EBUSY`，同时保留原 Win32 错误码。调用方的中止信号会控制每次等待，因此在退避期间取消会在再次尝试原生发布前停止。

发布过程仍使用 `ReplaceFileW`，保留 [Windows DACL 保留决策](2026-07-19-windows-atomic-write-dacl-preservation.zh.md)所规定的访问控制与替换元数据行为。重试不会回退到语义更弱的重命名操作。

## 测试

与宿主平台无关的绑定测试通过模拟 Koffi 精确产生共享冲突、字节范围锁冲突、最终成功、重试耗尽、不可重试错误立即失败及退避期间取消等结果。现有 Windows 原生覆盖继续验证成功替换会保留目标访问策略。

[Acidmoon 在 Discussion #425 中报告了反复出现的 Win32 32 失败及立即重试即可成功的行为](https://github.com/deepseek-ai/deepseek-harness/discussions/425)；[liuyib 独立确认该失败经常发生](https://github.com/deepseek-ai/deepseek-harness/discussions/425#discussioncomment-18170066)。Microsoft 将[错误 32 和 33 定义为共享冲突与字节范围锁冲突](https://learn.microsoft.com/en-us/windows/win32/debug/system-error-codes--0-499-)，并记录了 [`ReplaceFileW` 的访问权限和元数据语义](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew)。

## 备选方案

**回退到 `rename` 或 `MoveFileExW`。** 不予采用，因为绕过 `ReplaceFileW` 会放弃替换元数据的保留能力，并可能削弱原子写入路径明确负责的 DACL 行为。

**重试每一种 `ReplaceFileW` 失败。** 不予采用，因为路径缺失、访问被拒、参数无效和存储错误都不是瞬时共享冲突；延迟这些错误会掩盖有用的失败信息，却无法提高可靠性。`ReplaceFileW` 结果码 1175–1177 还可能使文件名或继承的元数据处于部分变更状态，因此重复调用可能会针对已经变化的输入执行。

**公开重试配置。** 不予采用，因为该有界时间表是针对已有文档记录的 Windows 时序条件的实现级处理，目前没有部署证据要求公开调节接口。

**无限重试。** 不予采用，因为持久的外部锁必须保持可观察性，且不得使面向模型的文件操作挂起。

## 影响

Windows 文件替换可以容忍扫描器和索引器造成的短暂锁定窗口，同时不改变成功发布的语义。持久冲突会在返回 `EBUSY` 前安排总计 175 毫秒的退避；事件循环延迟可能增加实际经过时间。其他所有失败仍保持原有时序。聚焦测试无法复现真实的防病毒软件竞态，因此原生平台结果和报告者确认仍是该触发条件的运行证据。
