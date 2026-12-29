---
id: dsh-antigravity-acp-docs-index
title: '@pianner/dsh-antigravity-acp 设计文档总目录'
status: active
version: 0.4.0-rc.1.3
target_host: 'DeepSeek Harness ^0.4.0-rc.1 (verified on 0.4.0-rc.1)'
upstream_protocol: 'Official agy acp >=1.5.28 (verified on 1.6.4, @agentclientprotocol/sdk@2.9.1)'
updated: 2026-12-29
---

# `@pianner/dsh-antigravity-acp` 设计文档体系

本目录是 `@pianner/dsh-antigravity-acp` 的**唯一权威技术文档真源**，参照 **Google Engineering Design Doc** 与 **Apache Hadoop Specification** 范式组织，全面反映当前 `0.4.0-rc.1.3` 实现，不保留历史草稿或冲突补丁。

---

## 文档地图

| 文档 | 角色定位 | 适用读者 |
|---|---|---|
| [AGENTS.md](../AGENTS.md) | 工程协作红线、常用命令与 AI 代理检索路由 | AI Agent / 协作者 |
| [DESIGN.md](DESIGN.md) | **主设计文档**：背景目标、非目标、系统全景架构、RFC 2119 核心不变量、安全/隐私模型、架构决策记录（ADR）、兼容性与验收策略 | 架构师 / 研发 / 审稿人 |
| [design/01-protocol-and-lifecycle.md](design/01-protocol-and-lifecycle.md) | **核心专题一**：ACP 进程模型、休眠自愈、双段看门狗、有界回收与错误归因 | 研发 / 稳定性评审 |
| [design/02-session-cursor-and-recovery.md](design/02-session-cursor-and-recovery.md) | **核心专题二**：去指纹持久化、两阶段游标、多目录/附件、Fork/Rewind 与旧会话接管 | 研发 / 存储评审 |
| [design/03-catalog-and-model-routing.md](design/03-catalog-and-model-routing.md) | **核心专题三**：SWR 非阻塞模型目录、思考档位容错与跨家族守卫 | 研发 / 路由评审 |
| [design/04-permissions-and-mcp-bridges.md](design/04-permissions-and-mcp-bridges.md) | **核心专题四**：DSH 权限裁决矩阵、回环 MCP 桥与 Orchestrator 原生编排 | 研发 / 安全评审 |
| [design/05-observability-and-client-ui.md](design/05-observability-and-client-ui.md) | **核心专题五**：真实计费解耦、分段思考与时间线交错投影、原生质感只读卡片、流式状态胶囊与 Client UI | 前端 / 体验评审 |
| [design/06-composer-ux-and-config-simplification.md](design/06-composer-ux-and-config-simplification.md) | **核心专题六（已实施 / Active）**：配置收敛、方案 B 会话级 `agy` 沙箱芯片、概述瘦身、对话框精细 UX 规范与 4 批次本地交付验收方案 | 产品 / 前端 / 体验评审 |
| [CONTRACTS.md](CONTRACTS.md) | **外部契约真源**：经实测核验的 DSH `^0.4.0-rc.1` 宿主 API 与 `agy 1.6.4` ACP 协议规范 | 研发 / 升级维护者 |
| [STANDARDS.md](STANDARDS.md) | **研发与迭代规范**：DSH/ACP 合规基线、变更准入 DoR/DoD 及宿主/CLI 升级 SOP | 维护者 / AI Agent |
| [DETAIL.md](DETAIL.md) / [DETAIL.zh.md](DETAIL.zh.md) | DSH 插件管理器详情页元信息（由 `locale/en.json` 与 `locale/zh.json` 引用） | 终端用户 |

---

## 按场景阅读路径

| 场景 | 推荐路径 |
|---|---|
| **架构评审 / 快速理解全局设计** | [DESIGN.md](DESIGN.md) → 按需深入 `design/01..06` |
| **排查断连、休眠卡死、游标/Fork/回退问题** | [design/01-protocol-and-lifecycle.md](design/01-protocol-and-lifecycle.md) → [design/02-session-cursor-and-recovery.md](design/02-session-cursor-and-recovery.md) |
| **排查模型菜单、思考档位失配、切模锁定** | [design/03-catalog-and-model-routing.md](design/03-catalog-and-model-routing.md) |
| **核查审批、沙箱、MCP 工具桥、子代理编排** | [design/04-permissions-and-mcp-bridges.md](design/04-permissions-and-mcp-bridges.md) |
| **开发 Client UI、状态胶囊、只读卡片与诊断** | [design/05-observability-and-client-ui.md](design/05-observability-and-client-ui.md) → [design/06-composer-ux-and-config-simplification.md](design/06-composer-ux-and-config-simplification.md) |
| **升级 DSH 宿主版本或跟进 `agy` 新版能力** | [STANDARDS.md](STANDARDS.md) → [CONTRACTS.md](CONTRACTS.md) |
