# Changelog

All notable changes to `@pianner/dsh-antigravity-acp` are documented in this file.

## [Unreleased] — v0.2.0（架构定稿，已审毕待实施）

完整设计文档集见 [docs/README.md](docs/README.md) 与 [docs/04-ARCHITECTURE-v0.2.md](docs/04-ARCHITECTURE-v0.2.md)。

### Planned
- **抗卡死、合盖自愈与非阻塞目录**：SWR 模型目录（0ms 命中磁盘 `lastGoodCatalog` + `Cached` 角标 + `llm/models-updated` 增量刷新 + 冷启动 2.5s 前台上限）；休眠时钟跳变探测 + 20s 首包/120s 运行期双段看门狗（审批与 MCP 桥活跃期暂停）+ 零副作用最多 1 次透明重建重发 + 有界 `waitForExit` 强杀释放锁；8 KiB `stderr` 环形缓冲精准归因。
- **去指纹与两阶段游标恢复**：废除 `lastUserSignature` 哈希校验，改用基于 `Message.id` 的 `lastForwardedMessageId` 两阶段提交游标（兼容宿主独立 `compaction-checkpoint`）；`session/resume` → `session/load`（带 `replaying` 回放门禁）两级恢复，瞬态失败保留原 `agySessionId`。
- **切模、极薄守卫与单一 Subagent 路由**：同家族模型与 `thought_level` 自由热切；跨家族守卫收敛为极薄 `agent/pre-step`（单会话拉回 + `LlmError`，移除 `notice.js` 与 `appendPluginRecord`）；始终挂载 `dsh_subagents` 并剔除 `dsh_tools` 重叠委派工具，结算附带 `lastSummary`；拒绝非对话 `utility()` 后台调用。
- **DSH 风格权限预设（方案 B）**：移除插件侧 `autoApproveTools` 开关，不再传递 `--dangerously-skip-permissions`，完全由 DSH 原生 `/permission` 在 `onPermission` 层 0 重启动态控制（严守 `approvalPolicy === 'never'` fail-closed 与 `auto-review` 边界，透传 `$/cancel_request` 取消信号）。
- **可观测性解耦与零侵入原生渲染**：过滤 `interaction_<hex8>`、分离思考与正文并沉淀 `<= 2 KiB` `lastSummary`；`stream()` 仅发射真实 `billedUsage`，原生 `usage` 胶囊直接显示真实缓存命中；实时动作与上下文 `used/size`（含 `/compact` 即时刷新）经 `/api/antigravity-acp/status`（`ctx.connection.fetch` NDJSON）驱动 dock 极简状态胶囊；彻底移除 `conversation.chat.node` 与 `usage` shadow。

---

## [0.1.0] — 2026-12-17

### Added
- 初始发布 `@pianner/dsh-antigravity-acp@0.1.0`（基于 `dsh >=0.3.0-rc.2 <0.4.0-0`）。
- 原生 `agy acp` 会话适配（`LlmAdapter`）：模型与 `thought_level` 发现及会内切换、图片输入支持、`file://` Markdown 链接流式改写、`/compact` per-agent shadow。
- 精选 `dsh_tools` loopback HTTP MCP 桥（自动屏蔽与 `agy` 重叠的文件/终端/搜索/技能工具）与 `dsh_subagents` 兜底桥。
- SWR 磁盘+内存配额缓存（`agy usage --json`）与双用量投影（累计账单/缓存命中率 + 单轮明细 + 上下文占用对齐）。
- 跨家族模型锁（`ModelFamilyGuard`）、进程级 `storageGate` 与复合串行卸载清理（见 [docs/archive/DESIGN-lifecycle.md](docs/archive/DESIGN-lifecycle.md)）。
- 支持 Subagent 通过 `agent-message` 进入 Antigravity ACP。

---

## DSH 宿主兼容矩阵

| 插件版本 | DSH 宿主版本 | Node.js | `agy` CLI | 说明 |
|---|---|---|---|---|
| `0.1.0` | `>=0.3.0-rc.2 <0.4.0-0` | `>=22.19` | `>=1.5.28` | 已发布基线版本 |
| `0.2.0` (planned) | `>=0.3.0-rc.2 <0.4.0-0`（基准 `0.3.0-rc.4`） | `>=22.19` | `>=1.5.28` | 对齐 `0.3.0-rc.4` 契约，解决卡死/恢复/审批/可观测性问题 |
