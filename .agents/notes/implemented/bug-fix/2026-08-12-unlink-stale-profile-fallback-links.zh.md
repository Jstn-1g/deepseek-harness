# Agent Note: 用 unlink 删除过期的 profile 回退链接而非 rmSync

Status: implemented

[English](2026-08-12-unlink-stale-profile-fallback-links.md) | 中文

## 问题

`healProfilesModuleFallback` 在安装位置迁移时会把 `$DSH_HOME/profiles/node_modules` 中的条目重新指向新目标，而 Windows 主机上这些条目是 junction。`ensureSymlink` 原先用 `rmSync(link)` 删除过期条目，但 Node 在删除时把 junction 当作目录处理：不带 `recursive` 的 `rmSync` 会抛 `ERR_FS_EISDIR`，于是从迁移后的安装或第二个 worktree 启动时，每次都会在应用引导前崩溃。`replaces a wrong symlink` 单元测试在 Windows 上正好在该删除调用处复现了这一崩溃。多个 launcher 并发启动还会形成第二类故障：另一个进程可能在 `lstatSync`、`readlinkSync`、`unlinkSync`、`symlinkSync` 与原先的一次性创建校验之间使当前观察失效。POSIX 主机上，报告涉及的读取或删除竞态会表现为 `ENOENT`；Windows 还可能把创建中的 junction 暂时呈现为普通目录，或在所有进程都修复到相同目标时返回瞬态 `EINVAL`、`EPERM` 与 `EBUSY`。

## 决策

`ensureSymlink` 改用 `unlinkSync(link)` 删除过期链接。`unlink` 在所有平台上都只删除重解析点或符号链接本身、绝不进入目标目录，从而保住该函数“真实目录永远不会被删除”的大声失败保证。

每条受管链接最多尝试 16 次，并且只会在观察到竞态形态后同步等待 1 ms。检查阶段会重试 Windows 共享冲突，并在同一上限内确认瞬态非符号链接视图；读取阶段重试 `ENOENT`／`EINVAL`／`EPERM`／`EBUSY`；删除阶段重试 `ENOENT`／`EPERM`／`EBUSY`；创建阶段重试 `EEXIST`，并且仅当重新检查发现目标已存在或检查本身也处于繁忙状态时，才重试 `EPERM`／`EBUSY`。重试耗尽后重新抛出原始文件系统错误或持久存在的真实条目错误；其他文件系统故障会立即失败。

一次修复会记住最初观察到的过期目标，以及创建是否输给了已存在的目标。删除前立即执行第二次读取，以缩小过期读取窗口：相同目标的竞态胜方视为成功；如果此时已经观察到另一个不同的替换目标，则大声失败，不在这次观察后删除它。Node 不提供“比较后删除”原语，因此这里保证的是相同目标收敛与尽力检测冲突写入方，而不是跨安装锁。[profile-plugin-bundles 决策](../architecture/2026-08-05-profile-plugin-bundles.zh.md)继续拥有回退目录的双锚点解析；本 note 拥有过期链接替换原语及其并发修复行为。

## 考虑过的替代方案

**`rmSync(link, { recursive: true })`。** Node 24 上它只删 junction、不跟随目标，但 `recursive` 会在 `lstat` 守卫与删除之间链接被替换成真实目录时静默删除该目录，削弱守卫存在所依据的大声失败契约。

**`rmdirSync(link)`。** Windows 上同样能删 junction，但它读起来像“删目录”，而 `unlinkSync` 才是仓库现有的 junction 清理惯例。

**无条件删除并重建所有条目。** 正确，但每次启动都翻动未变化的链接，并扩大并发修复的竞态窗口。

**锁住整个回退目录。** 这样会串行处理所有链接，但 launcher 在启动前还必须实现崩溃安全的锁所有权与过期锁回收。同一安装的普通并发 launcher 都会写入相同且确定的目标，因此逐链接有界收敛已经足够。

## 后果

Windows 启动现在可以修复迁移后的安装或第二个 checkout，而不是以 `ERR_FS_EISDIR` 崩溃；POSIX 行为不变，因为 `unlinkSync` 同样能 unlink 普通符号链接。同一安装的多个进程并发启动时，即使某个进程在检查、读取、删除、创建或校验阶段抢先完成，最终也会收敛。确定性测试覆盖所有允许重试的瞬态错误码、Windows 瞬态非符号链接视图、重试耗尽、相同目标竞态胜方、已经观察到的外部目标，以及立即失败的非竞态故障。Windows 压力验证反复让 24 个进程修复 240 条过期链接，全部完成且没有失败；不同安装若并发写入不同目标，则在观察到冲突时仍会失败。
