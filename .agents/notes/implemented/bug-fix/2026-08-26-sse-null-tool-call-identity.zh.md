# Agent Note: 在 null SSE 后续分片中保留工具调用身份

Status: implemented

[English](2026-08-26-sse-null-tool-call-identity.md) | 中文

## Problem

部分 OpenAI 兼容网关会在首个 SSE 分片中发送工具调用 id 与函数名，然后在发送参数片段时把这些字段显式重复为 null。DeepSeek 转换器曾把每个非 undefined 字段都视为替代值，因此 null 后续分片会抹去已经建立的身份，并用空 id 与空名称关闭调用。即使提供方已经给出有效名称，loop 也会尝试执行未知工具。

## Decision

DeepSeek 协议类型允许工具调用 id 与函数名的后续字段为 null。转换器把 null 与 undefined 身份视为缺失，为每个协议索引保留最新的非 null 值，并继续拼接参数片段。后续非 null 值仍会替代较早值，因此除显式 null 后续分片之外，适配器既有行为保持不变。

## Evidence and attribution

[salaheddine-11 在 Discussion #4671 中报告了失败网关分片，并定位到两个替代保护条件](https://github.com/deepseek-ai/deepseek-harness/discussions/4671)。聚焦回归测试通过 JSON SSE 转换入口复现这三个分片，并断言发出的增量分片与最终工具调用块。

[argszero 独立确认了源码位置，并提出更广泛的“首个非 null 值不可变”规则](https://github.com/deepseek-ai/deepseek-harness/discussions/4671#discussioncomment-18167026)。本次有界修复保留适配器现有的非 null 替换行为，只阻止报告中已经证实的 null 覆盖。

## Testing

转换器回归测试覆盖首个分片身份加显式 null 后续分片的确切序列。无密钥 ACP 组合测试会通过 DeepSeek 适配器启动真实示例，在本地 SSE 上提供相同 null 后续分片，执行具名工具，并验证提供方回传与持久工具事件都保留原始调用 id。

## Alternatives considered

**固定首个非 null 身份。** 已否决，因为报告证明的是 null 后续分片，而不是相互冲突的非 null 值；固定首值会改变适配器处理提供方稍后补充或更正身份时的方式。

**同时忽略空字符串或合成缺失身份。** 已否决，因为这是范围更广的修复，并带来独立的冲突、持久化与回放后果。本决策只改变提供方协议边界上已有证据的显式 null 字段。

## Consequences

兼容网关可以发出显式 null 身份后续分片，而不会把有效工具调用变成空名称调用。非 null 重复值继续遵循后写入值胜出，空字符串后续分片也保留既有行为；这些情况需要独立证据与设计。
