---
id: dsh-antigravity-acp-docs-index
title: '@pianner/dsh-antigravity-acp 技术文档集总索引'
status: final
version: 0.2.0
target_host: 'DeepSeek Harness 0.3.0-rc.4'
upstream_protocol: 'Official agy acp >=1.5.28 (@agentclientprotocol/sdk@2.9.1)'
audience: [human, agent]
updated: 2026-12-24
---

# `@pianner/dsh-antigravity-acp` 技术文档集

本目录构成 `@pianner/dsh-antigravity-acp`（DeepSeek Harness 官方 `agy acp` 专精轻量插件）的**统一知识库与设计真源**。文档集完整汇总了项目自 `v0.1.0` 至 `v0.2.0` 的需求演进、生态竞品调研、架构决策记录（ADR）、DSH `0.3.0-rc.4` 实测宿主契约、代码审计结论、`v0.2` 架构与模块设计以及实施验收剧本，兼顾**人类工程师的系统阅读体验**与 **AI 编程代理的按需精准检索效率**。

---

## 1. 文档全景地图

| 编号 | 文档 | 核心主题 | 真源级别 | 适用读者 |
|---|---|---|---|---|
| **入口** | [AGENTS.md](../AGENTS.md) | AI Agent 工程协作指令、命令速查、架构边界与硬性红线 | **权威规范** | AI Agent / 协作者 |
| **01** | [01-REQUIREMENTS.md](01-REQUIREMENTS.md) | 产品定位、`v0.1 → v0.2` 痛点演进、8 条不可违背红线与非目标边界 | **产品真源** | 产品 / 研发 / 审稿人 |
| **02** | [02-ECOSYSTEM-AND-ADR.md](02-ECOSYSTEM-AND-ADR.md) | DSH 生态四大 ACP 范式横向调研、类反代风控剖析、IDE 实践借鉴与 ADR-0001 / ADR-0002 | **选型依据** | 架构师 / 审稿人 |
| **03** | [03-DSH-CONTRACTS.md](03-DSH-CONTRACTS.md) | 经源码核验的 DSH `0.3.0-rc.4` 宿主 API 契约、陷阱清单与 ACP SDK `2.9.1` 协议细节 | **契约真源** | 研发 / AI Agent |
| **04** | [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) | `v0.2` 系统全景架构、六大核心模块详细设计、状态机与完整边界行为矩阵 | **设计真源** | 研发 / 架构师 / AI Agent |
| **05** | [05-AUDIT-v0.1-TO-v0.2.md](05-AUDIT-v0.1-TO-v0.2.md) | `v0.1.0` 历史四轮终审演进脉络、`v0.2` 审计 P0/P1/P2 问题清单与闭环追踪表 | **审计档案** | 审稿人 / 维护者 |
| **06** | [06-IMPLEMENTATION-AND-VERIFICATION.md](06-IMPLEMENTATION-AND-VERIFICATION.md) | `v0.2` 分阶段里程碑（M1–M5）、文件级改动映射、单测矩阵与真机联调验收剧本 | **执行手册** | 研发 / QA / AI Agent |

---

## 2. 按任务场景的推荐阅读路径

> [!TIP]
> **面向 AI Agent 的按需阅读原则**：除非执行全局架构评审，否则请勿一次性全量加载全部文档。先阅读 [AGENTS.md](../AGENTS.md) 确立约束，再依据当前任务按下表精准定位目标文档。

| 任务场景 | 推荐阅读顺序 |
|---|---|
| **快速了解项目全貌与设计取舍** | [01-REQUIREMENTS.md](01-REQUIREMENTS.md) → [02-ECOSYSTEM-AND-ADR.md](02-ECOSYSTEM-AND-ADR.md) → [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) |
| **开始实施 `v0.2` 代码重构** | [AGENTS.md](../AGENTS.md) → [03-DSH-CONTRACTS.md](03-DSH-CONTRACTS.md) → [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md) → [06-IMPLEMENTATION-AND-VERIFICATION.md](06-IMPLEMENTATION-AND-VERIFICATION.md) |
| **排查宿主 API 兼容性或审批/存储故障** | [03-DSH-CONTRACTS.md](03-DSH-CONTRACTS.md) → [05-AUDIT-v0.1-TO-v0.2.md](05-AUDIT-v0.1-TO-v0.2.md) |
| **评估为什么不走 MCP 停泊续轮或替换 AgentFactory** | [02-ECOSYSTEM-AND-ADR.md](02-ECOSYSTEM-AND-ADR.md#2-生态竞品与四大范式横向对比) → [02-ECOSYSTEM-AND-ADR.md](02-ECOSYSTEM-AND-ADR.md#5-架构决策记录adr) |
| **开展代码评审或真机联调验收** | [05-AUDIT-v0.1-TO-v0.2.md](05-AUDIT-v0.1-TO-v0.2.md) → [06-IMPLEMENTATION-AND-VERIFICATION.md](06-IMPLEMENTATION-AND-VERIFICATION.md) |

---

## 3. 版本与基线事实速览

- **包名与分发**：`@pianner/dsh-antigravity-acp`（公开包，`"type": "module"`，零构建步骤，`src/` 直接运行）
- **运行环境**：Node.js `>=22.19`；DeepSeek Harness `0.3.0-rc.4`（精确版本）；官方 `agy` CLI `>=1.5.28`
- **核心执行切面**：`LlmAdapter`（主干）+ 极薄 `agent/pre-step`（跨家族门禁）+ `ctx.connection.fetch`（运行态与配额只读路由）+ 单一精选回环 MCP 桥（`dsh_tools` / `dsh_subagents`）
- **验证入口**：全量静态守卫与单元测试统一执行 `npm run check`
- **v0.3 增量（2026-12-18，后续持续更新至 2026-12-24）**：ACP 工具活动只读可见性（`plugin:antigravity-acp/tool-activity` + 自有 `antigravity-tool-activity` 节点）；DSH 回退仅提示并重锚游标；旧会话接管。后续添加：`session/fork` 与切点保护、原生 `available_commands_update` / plan 只读快照与节点、默认开启可关闭的 `dangerouslySkipPermissions`（受限 `/permission` 自动撤销）、无启动指纹门禁与 `agyHome`/XDG 数据目录恢复、诊断路由与设置页、送达状态与权限审计、并发保护、以及 Orchestrator 不挂 `dsh_subagents` 桥。详见 [04 §13](04-ARCHITECTURE-v0.2.md) 与 [CHANGELOG](../CHANGELOG.md)。

---

## 4. 文档维护与演进约定

1. **单一真源原则**：宿主机制事实统一维护在 [03-DSH-CONTRACTS.md](03-DSH-CONTRACTS.md)，模块设计统一维护在 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md)，其余文档仅以链接引用，避免多处拷贝产生内容漂移。
2. **契约变更必先核验**：当 DeepSeek Harness 升级至新的 `0.3.x` / `0.4.x` 版本时，须先核对宿主源码并更新 [03-DSH-CONTRACTS.md](03-DSH-CONTRACTS.md)，再同步调整模块设计与 [AGENTS.md](../AGENTS.md)。
3. **代码与文档同步提交**：凡涉及配置项、`BindingStore` Schema、Client 槽位、错误码或公共行为变更，必须在同一变更中更新对应文档与 [CHANGELOG.md](../CHANGELOG.md)。

---

## 5. 插件市场元数据与历史档案

| 文档 | 用途 | 状态 |
|---|---|---|
| [DETAIL.md](DETAIL.md) / [DETAIL.zh.md](DETAIL.zh.md) | 插件市场与 DSH 设置页展示的能力说明与限制（`locale/en.json` → `DETAIL.md`，`locale/zh.json` → `DETAIL.zh.md`） | 活跃（市场元数据） |
| [archive/DESIGN-lifecycle.md](archive/DESIGN-lifecycle.md) | `v0.1.0` 生命周期与接入面设计终稿（含 §8 Subagent 接入与包命名） | 历史已实施档案 |
| [archive/DESIGN-lifecycle.review-v6.md](archive/DESIGN-lifecycle.review-v6.md) | `v0.1.0` 第四轮终审记录（连同 `archive/DESIGN-lifecycle.review*.md`） | 历史评审档案 |
| [archive/DESIGN-v0.2.md](archive/DESIGN-v0.2.md) | `v0.2` 早期初稿（已整合升级至 [04-ARCHITECTURE-v0.2.md](04-ARCHITECTURE-v0.2.md)） | 历史初稿（已归档） |
| [archive/DSH-CONTRACTS.md](archive/DSH-CONTRACTS.md) / [archive/COMPETITORS.md](archive/COMPETITORS.md) / [archive/adr/0001-pure-acp-and-native-tools.md](archive/adr/0001-pure-acp-and-native-tools.md) | 早期拆分草稿（已整合升级至 `02` / `03`） | 历史草稿（已归档） |
