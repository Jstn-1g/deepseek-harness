# Agent Note: JSONL 损坏 header 隔离

Status: implemented

[English](2026-08-27-jsonl-corrupt-header-isolation.md) | 中文

## Problem

JSONL 编目发现只读取每个工件的 header，但一个结构无效的 Zstandard header frame 会拒绝整份列表。手工重新压缩后首个 frame 同时包含 header 与事件正文的工件，会因此阻止无关 Session 到达 workspace 和 subagent consumer。空白、不完整和非 header 工件则会被静默省略，造成相反风险：只包含受损已配置工件的根会看起来像空根。

已提交序列重叠是另一类缺陷。两条记录可能拥有同一个序号和不同 payload，因此单靠序列位置无法确立哪条事件或哪段 suffix 才是权威历史。编目可用性不能暗中变成修复策略。

## Decision

JSONL 后端在编目发现期间只分类可以确认的 header 格式失败：缺少完整 header 记录、首条记录不是格式正确的 Session header、Zstandard framing 无效、header frame 验证失败，或首个 frame 不恰好只包含一行 header。每个已配置工件路径最多警告一次；只有至少还存在一个无关的有效已配置工件可编目时，才排除该目录。

根内存在已配置工件却没有任何有效 header 时会拒绝，而不会呈现为空根。有效 header 的编码 id 若也在另一个 project 中命名被排除目录，则会按歧义拒绝，并覆盖文件系统大小写 alias。相反编码、旧布局、存储身份失败、重复有效 id、取消、权限错误和其他文件系统失败保留原有 fail-closed 行为。定向读取始终执行完整验证，并拒绝被排除工件。

已提交日志 scanner 会把向后的序列值识别为非单调重叠，并明确自动选择历史并不安全。它不会去重、截断、重新分 frame 或替换工件。恢复操作方或工具必须保留原始证据、停止 writer、独立确立唯一权威历史、按已配置物理格式写入暂存工件，并在替换前验证冷加载。

## Alternatives considered

**任何畸形 header 都拒绝完整编目。** 拒绝，因为单个局部格式失败会阻断无关 Session，而发现流程并不需要读取受损事件正文。

**跳过所有畸形工件并允许空结果。** 拒绝，因为现有非空根可能看起来像新存储。用户或自动化随后可能在看不到所有既有 Session 都需要处置的情况下继续操作。

**捕获所有发现错误。** 拒绝，因为编码不匹配、不支持的布局、身份歧义、取消、权限拒绝和 I/O 故障都不能证明可以安全隔离单个 Session。吞掉这些错误可能隐藏错误根或不可用存储。

**自动保留第一条同序号事件，或重建单 frame 工件。** 拒绝，因为重复序号可能包含来自不同 Session 的内容，而可读 plaintext stream 不能证明哪段历史权威。物理重新分 frame 还要求 writer 完全停稳、可逆暂存和冷加载检查，这些都不是启动发现能够提供的。

## Consequences

一个畸形 header 工件不再阻塞健康 Session 的列表与 snapshot，其警告会命名路径、固定失败类别和第一项可逆操作。畸形 Session 仍无法通过 id 访问，而根级或身份级不确定性仍以错误形式暴露。

编目发现仍不检查事件正文，因此 header 有效但已提交序列损坏的工件仍会出现在列表中，并只在定向加载时失败。这样保留了只读元数据的扩展性，也避免把启动变成无界健康扫描。单元覆盖固定 raw 与 Zstandard 隔离、单 frame 重新压缩、全无效拒绝、有效/损坏 id 冲突、定向读取拒绝、警告去重，以及向后重叠与向前 gap 的诊断区别。
