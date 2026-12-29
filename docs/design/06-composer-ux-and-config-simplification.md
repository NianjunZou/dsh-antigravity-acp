---
id: design-06-composer-ux-and-config-simplification
title: '专题六：配置收敛、会话级 agy 沙箱、概述瘦身与对话框精细化 UX 设计'
status: active
version: 0.4.0-rc.1.3
updated: 2026-12-29
---

# 专题六：配置收敛、会话级 `agy` 沙箱、概述瘦身与对话框精细化 UX 设计

> 上一篇：[专题五：可观测性与 Client UI](05-observability-and-client-ui.md) ｜ 返回 [主设计文档](../DESIGN.md) ｜ [文档总目录](../README.md)

**状态**：已实施（`active`）。所有设计决策均已落地，按 §7 四批次完成本地安装与核验。
**涉及模块**：`src/host/config.js`、`src/host/binding-store.js`、`src/host/adapter.js`、`src/host/diagnostics.js`、`src/host/runtime-status.js`、`src/client/index.js`、`docs/DETAIL.md`、`docs/DETAIL.zh.md`、`locale/en.json`、`locale/zh.json`、`tests/*.test.js`

> **已锁定核心决策**
> 1. **会话级 `agy` 沙箱 → 方案 B（常驻直达）**：在 `conversation.input.left`（`id: 'antigravity-acp-sandbox'`，`order: 5`）常驻轻量开关芯片，紧邻 `完全权限 ⌄` / `Plan` 右侧一键切换；底栏 `● ACP` 会话面板仅在开启时展示只读 `沙箱` 微徽标，不放重复开关。
> 2. **权限控制彻底收口**：移除插件设置页的 `跳过 agy 权限确认（危险）` UI 开关，完全跟随输入框左下角 DSH `/permission`；设置页仅保留 1 项全局环境开关 `清理代理环境变量`（底层 `Config` Schema 保留旧键兼容手写 YAML）。
> 3. **零发版本地交付**：保持 `package.json` 版本 `0.4.0-rc.1.3`，分 4 批完成实现、单测、快照、打包与桌面端内置 `pnpm` 安装，由用户在回合结束后 `Cmd+Q` 重开生效。

---

## 1. 背景与现状痛点

在桌面端 `0.4.0-rc.1.3` 实机使用与界面走查中，暴露出四类影响心智清晰度与交互质感的问题：

1. **插件设置与会话权限存在双轨冲突，全局沙箱影响面过大**
   - [src/host/config.js](../../src/host/config.js) 当前向用户暴露 3 个全局开关：`sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions`。
   - `dangerouslySkipPermissions` 默认开启，但 `#effectiveSessionConfig()` 在用户选择任何受限 DSH `/permission` 预设（`read-only` / `workspace-write` / `auto` / `custom`）或 `approvalPolicy === 'never'` 时已会自动将其撤销；而在 `danger-full-access` 下 `onPermission` 本身也会直接放行。该开关实际仅剩「完全权限下省一次 RPC 往返」的微弱差异，却与输入框左下角原生 `/permission` 控件构成两套相互打架的权限心智。
   - `sandbox`（`--sandbox` 终端隔离）位于 `RESTART_CONFIG_KEYS`，在全局设置修改一次会重启**所有**活跃 Antigravity 会话，无法按项目/任务差异化控制。
2. **插件「概述」页过于啰嗦且包含过期信息**
   - [docs/DETAIL.zh.md](../DETAIL.zh.md) / [docs/DETAIL.md](../DETAIL.md) 将内部实现细节（`lastGoodCatalog`、`20s/120s` 看门狗、`prepareCall`、`withDispatchCompatibleReasoning` 等）直接展示给终端用户，且仍保留已过时的条目（如设置页旧版会话诊断列表、不再准确的 `agy mode` 未暴露说明）。
   - [locale/zh.json](../../locale/zh.json) / [locale/en.json](../../locale/en.json) 的顶部一句话简介也偏长，在插件列表中容易折行截断。
3. **对话框上下两行存在信息重复与视觉撞脸**
   - **双重上下文打架**：底栏 `ComposerStatusPill` 常驻输出 `ACP 上下文 183K/1M (17%)`，紧邻其右侧的原生 `ContextMeter` 又渲染 `○ xx%`，两者表达同一概念。
   - **圆环语义相反且撞脸**：输入框工具栏 `ComposerQuotaPill` 的圆环代表「**剩余**配额」，底栏 `ContextMeter` 的圆环代表「**已用**上下文」，视觉上高度相似却一正一反。
   - **常驻低价值噪声**：底栏在正常空闲态仍常驻 `免审批` 等静态文字，挤占窄窗口下的水平空间，且纯文字触发器与原生图标胶囊质感不统一。
4. **状态浮层与单轮用量浮层文本密度偏高**
   - `ComposerStatusPill` Popover 将长段说明文案与操作区纵向堆叠，缺乏一目了然的指标分区（Bento 卡片化），用户扫描「当前上下文」与「本会话累计计费」效率低。
   - `AssistantTurnUsageAction` 弹窗底部的解释段落过长，可压缩为单行精准短注。

---

## 2. 目标、非目标与核心不变量（RFC 2119）

### 2.1 目标
- **设置极简化**：插件详情页 `plugins.bundle.config` 的用户可见配置收敛至 **1 项环境开关**（`stripHostProxyEnv`）。
- **沙箱会话化（方案 B）**：将 `agy` `--sandbox` 控制下沉至输入框左下角常驻芯片，支持新会话首轮前预选、空闲态一键切换并复用同一 `agySessionId` 无损恢复上下文。
- **概述一屏化**：面向用户的 `DETAIL.zh.md` / `DETAIL.md` 控制在 1 屏以内、零内部符号；`locale/*.json` 简介控制在单行以内。
- **对话框精细化**：消除上下文重复展示、区分配额与上下文视觉符号、实现动静分离的状态触发器与紧凑 Bento 双指标卡会话面板。

### 2.2 非目标
- **不引入前端构建工具链**：`src/client/index.js` 维持零构建单文件 ESM、`require('react')` / `require('react-dom')` 约束。
- **不修改 DSH 宿主核心**：所有交互严格基于既有公开槽位与 HTTP 路由，绝不 shadow DSH 原生 `conversation.chat.node` key 或 `ContextMeter` / `StatsPills`。
- **不破坏既有配置与存储**：保留 `Config` Schema 全部既有键与 `BindingStore v1` 磁盘布局，旧版 `cordis.patch.yml` 与历史 binding 零迁移可读。
- **不强杀活跃回合**：会话级沙箱切换 **MUST NOT** 在回合流式执行期间中断正在运行的 `agy` 工具调用。

### 2.3 核心不变量
1. **向后兼容不变量**：`src/host/config.js` **MUST** 保留 `sandbox`、`stripHostProxyEnv`、`dangerouslySkipPermissions` 三个 `.volatile()` 布尔键；`src/host/acp-process.js` **MUST** 维持 `if (config.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions')` 静态门禁（对齐 `scripts/check.mjs` 安全守卫）。
2. **零重启误伤不变量**：切换某个会话的 `sandbox` **MUST** 仅影响该 `sessionId` 的进程生命周期，**MUST NOT** 影响或重启其他会话的 `agy acp` 进程。
3. **上下文连续性不变量**：会话级 `sandbox` 切换触发的进程重建 **MUST** 通过 `session/resume`（必要时回退 `session/load`）复用原有 `agySessionId`，不得丢失会话上下文或重置游标。
4. **单真源去重不变量**：当原生 `ContextMeter` 可展示上下文百分比时，`ComposerStatusPill` 在空闲正常态 **MUST NOT** 重复渲染 `ACP 上下文 X/Y (Z%)` 长文本；会话面板 **MUST NOT** 重复放置第二份沙箱 Toggle。
5. **无构建/零内部依赖不变量**：所有新增 UI 样式与颜色 **MUST** 复用 DSH `--dsw-alias-*` / `--dsw-radius-*` 令牌，遵循停用全量清理规范。

---

## 3. 需求一：插件配置收敛与权限自动收口

### 3.1 现有 3 项配置去留矩阵

| 配置键 | 当前位置 | 实际作用 | 处置决策 | 兼容策略 |
|---|---|---|---|---|
| `stripHostProxyEnv` | 插件设置页 | 启动 `agy` 时剔除 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（解决 Clash TUN + 残留代理变量导致区域 400） | **保留 UI 开关**（唯一全局环境开关） | 文案精简至 1 句短话，无变更 |
| `sandbox` | 插件设置页 | 向 `agy acp` 传递 `--sandbox` 开启终端命令隔离 | **移出设置页 → 下沉至输入框左下角（方案 B）** | Schema 保留并作为「未显式设置过的会话」默认值；既有全局 `sandbox: true` 仍自动生效 |
| `dangerouslySkipPermissions` | 插件设置页 | 向 `agy acp` 传递 `--dangerously-skip-permissions` | **彻底移除 UI 开关 → 完全跟随 DSH `/permission`** | Schema 保留（默认 `true`），若用户在 `cordis.patch.yml` 显式写死 `false` 则继续作为全局硬锁生效 |

### 3.2 `#effectiveSessionConfig(config, agent, sessionId)` 裁决表

| `config.dangerouslySkipPermissions`（YAML） | DSH 会话 `/permission` 预设 | `approvalPolicy` | 实际传递 `--dangerously-skip-permissions` | `onPermission` 行为 |
|---|---|---|---|---|
| `true`（默认） | `danger-full-access` | 任意（非 `never`） | **是**（免 RPC 加速） | 兜底 `allow_once` / `allow_always` |
| `true`（默认） | `read-only` / `workspace-write` / `auto` / `custom` | 任意 | **否**（自动剥离） | 实时按 DSH 预设矩阵与审批弹窗裁决 |
| `true`（默认） | 任意 | `never` | **否**（自动剥离） | fail-closed `reject_once` |
| `false`（用户 YAML 显式硬锁） | 任意 | 任意 | **否**（尊重硬锁） | 严格走 DSH `onPermission` 裁决 |

> **说明**：移除 `dangerouslySkipPermissions` UI 开关后，用户只需认知输入框左下角**一套** DSH `/permission` 控件；需要全局禁用的高级用户仍可通过 `cordis.patch.yml` 显式设定 `dangerouslySkipPermissions: false`。

### 3.3 插件详情页（`plugins.bundle.config`）精简布局

自上而下仅保留 3 个轻量区块：
1. **环境设置**：仅 1 个开关行 —— **清理代理环境变量**（短描述：`启动 agy 时忽略系统代理变量，Clash TUN 下报区域 400 时开启。`）+ 按需显示的「放弃更改 / 保存更改」栏，附 1 行极简提示：`权限与沙箱已下沉至会话输入框，按会话独立生效。`
2. **账户配额**：保留现有 5h / 7d 配额卡与手动刷新按钮。
3. **旧会话接管（条件渲染）**：仅当存在待接管或已接管旧会话时显示；为空时完全隐藏（保持既有行为）。

---

## 4. 需求二：会话级 `agy` 沙箱纳入对话框（方案 B 已锁定）

### 4.1 状态模型与优先级

- **存储扩展（`BindingStore v1`）**：在既有会话 binding 对象中新增可选字段 `sandbox?: boolean`，读取侧以 Zod `.optional().catch(undefined)` 宽容解析，保持 `version: 1` 零迁移向后兼容。
- **首轮前预选缓存（`AntigravityAcpAdapter`）**：维护内存表 `sandboxOverrideBySession: Map<string, boolean>`，用于保存尚无 binding 的新会话用户在首轮发消息前预选的沙箱状态；首轮 `#persistForkOrNewBinding()` 创建 binding 时同步写入 `sandbox` 字段并清理临时表项（会话销毁或 `dispose()` 时清理）。
- **单一解析公式**：
  ```js
  effectiveSandbox = sandboxOverrideBySession.get(sessionId)
    ?? binding?.sandbox
    ?? Boolean(config.sandbox)
  ```
- **派生继承规则**：
  - **Fork 子会话**：创建子 binding 时继承父 binding 的 `sandbox` 值（若未显式设置则留空继续跟随全局默认值）。
  - **Antigravity 子智能体**：继承父会话或全局 `config.sandbox`（`canToggleSandbox: false`，不向子会话暴露交互式开关，避免意外放宽隔离）。

### 4.2 切换状态机与无损恢复流程

```mermaid
stateDiagram-v2
    [*] --> Unbound: 新建会话 (未发消息)
    Unbound --> Unbound: setSandbox(enabled) 写 sandboxOverrideBySession
    Unbound --> BoundIdle: 首轮发送，持久化 binding.sandbox
    BoundIdle --> BoundIdle: setSandbox(enabled) 更新 binding.sandbox 并关闭旧 live 进程
    BoundIdle --> BoundRunning: 开始回合 (activePrompts > 0)
    BoundRunning --> BoundRunning: setSandbox 请求 -> 返回 409 ACP_TURN_IN_PROGRESS
    BoundRunning --> BoundIdle: 回合结束释放 activePrompts
    BoundIdle --> BoundRunning: 下一轮检测到 configMismatch -> 用同一 agySessionId resume
```

核心处理步骤（`adapter.setSessionSandbox(sessionId, enabled)`）：
1. 校验 `typeof enabled === 'boolean'`；否则返回 `400 DIAGNOSTICS_BAD_REQUEST`。
2. 若 `(this.activePrompts.get(sessionId) ?? 0) > 0`，拒绝并返回 `409 ACP_TURN_IN_PROGRESS`（前端开关在运行态亦置为 `disabled`）。
3. 若已有 binding，更新 `binding.sandbox = enabled`、`binding.updatedAt = now()` 并写回 `BindingStore`，随后清理临时表项；若无 binding，写入 `sandboxOverrideBySession.set(sessionId, enabled)`。
4. 若当前存在 live 进程且 `Boolean(live.config?.sandbox) !== enabled`，平滑调用 `reconnectSession(sessionId)`（有界 `session/close` 回收进程，**保留 `agySessionId`**）。
5. 调用 `statusService.update(sessionId, { sandbox: enabled })` 实时广播到 `/api/antigravity-acp/status` 流。
6. `#isSessionReusable()` 与 `acquireSession()` 的 `configMismatch` 判断同时比对 `Boolean(cached.config?.sandbox) !== Boolean(effectiveConfig.sandbox)`，确保下一轮一定以最新 `--sandbox` 参数重启并 `session/resume` 同一 `agySessionId`。

### 4.3 HTTP 路由契约（复用既有端点，不新增冗余路径）

| 路由 | 方法 | 契约变更 | 说明 |
|---|---|---|---|
| `/api/antigravity-acp/diagnostics?sessionId=<id>` | `GET` | 响应 `value` 中新增 `sandbox: boolean` 与 `canToggleSandbox: boolean`；**无 binding 时也返回当前有效值** | 供新会话首轮前渲染预选态 |
| `/api/antigravity-acp/diagnostics` | `POST` | 新增 `{ sessionId, action: 'setSandbox', enabled: boolean }`；该 action **允许无 binding 的新会话调用**（其余 action 仍返回 404） | 校验 localhost、部署状态及 `409` 运行中保护；返回 `{ sessionId, sandbox, hadLiveSession }` |
| `/api/antigravity-acp/status?sessionId=<id>&stream=1` | `GET` | NDJSON 快照新增 `sandbox: boolean` | `ComposerSandboxChip` 与 `ComposerStatusPill` 无需轮询即可实时同步状态 |

### 4.4 `ComposerSandboxChip`（方案 B）精细规格

对齐 DSH 原生 `InputBar.module.css`（Figma `ToggleButton` 规格：`height: 28px`、`13/20 medium`、`--dsw-radius-sm`）：

- **槽位注册**：`conversation.input.left`，`id: 'antigravity-acp-sandbox'`，`order: 5`（紧邻 `conversation.input.permission` / `conversation.input.plan` 右侧）。
- **几何与排版**：
  - `height: 28px`，`padding: 0 8px`（容器宽度 `<= 560px` 时收紧至 `0 6px`），`gap: 5px`，`border-radius: var(--dsw-radius-sm, 6px)`；
  - `font-size: 13px`，`line-height: 20px`，`font-weight: 500`，`white-space: nowrap`；
  - 左侧 `14px × 14px` 细线 SVG 沙箱盾盒图标（`strokeWidth: 1.5`，单色 `currentColor`）；
  - **固定短文案**：开启/关闭均显示 `沙箱`（英文 `Sandbox`），避免状态切换造成横幅抖动位移。
- **5 态视觉与交互矩阵**：

| 状态 | 触发条件 | 背景 / 描边 / 文本色 | 交互与无障碍属性 | Tooltip 文案 |
|---|---|---|---|---|
| **隐藏** | `!isAntigravity \|\| canToggleSandbox === false` | 不渲染 DOM（`return null`） | — | — |
| **空闲关闭（默认）** | `!sandbox && !busy && !isActive` | 透明底 / 无描边 / `--dsw-alias-label-tertiary`（hover 升 `--dsw-alias-interactive-bg-hover` + `--dsw-alias-label-secondary`） | `aria-pressed="false"`，点击触发 `setSandbox(true)` | `开启 agy 终端沙箱（仅当前会话）` |
| **空闲开启** | `sandbox && !busy && !isActive` | 浅主题底 `color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)`（回退 `--dsw-alias-interactive-bg-hover`）/ `0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent)` / `--dsw-alias-state-business-primary` | `aria-pressed="true"`，点击触发 `setSandbox(false)` | `已开启 agy 终端沙箱，点击关闭（下轮生效，保留上下文）` |
| **请求中** | `busy === true` | 保留目标态配色，`opacity: 0.7`，`cursor: wait` | `disabled`、`aria-busy="true"`，防连点 | `正在更新 agy 沙箱设置…` |
| **运行中锁定** | `isActive === true` | 保留当前开关色（便于辨认是否运行于沙箱内），`opacity: 0.5`，`cursor: default` | `disabled`、`aria-pressed={sandbox}` | `回合运行中暂不可切换 agy 沙箱` |

- **数据同步机制**：
  - 挂载及切换 `sessionId` 时执行一次 `GET /api/antigravity-acp/diagnostics?sessionId=<id>` 拉取 `sandbox` 与 `canToggleSandbox`（覆盖无 binding 新会话与 Hero 视图）。
  - 订阅同一份 `/api/antigravity-acp/status` NDJSON 流（或共享轻量 session store 避免双连接），实时响应 `status.sandbox` 与 `status.phase`（`isActive`）。
  - 窄屏适配：完全遵循 DSH 原生 `InputBar.module.css` 的 `.trailing` 自动换行与 `@container (max-width: 560px)` `gap: 8px`，绝不遮挡模型选择器。

---

## 5. 需求三：插件「概述」与元信息瘦身设计

### 5.1 用户文档与工程文档职责分离

| 文档 | 面向读者 | 信息密度与禁区 |
|---|---|---|
| [locale/zh.json](../../locale/zh.json) / [locale/en.json](../../locale/en.json) | 插件列表浏览者 | **单行一句话**（中文 ≤ 55 字，英文 ≤ 120 字符），严禁堆砌模块名与术语 |
| [docs/DETAIL.zh.md](../DETAIL.zh.md) / [docs/DETAIL.md](../DETAIL.md) | 插件详情页用户 | **1 屏以内（约 30–40 行）**；严禁出现内部函数名、常量、看门狗秒数、存储表结构或已废弃 UI 描述 |
| [DESIGN.md](../DESIGN.md) & `design/01..06` | 架构师 / 研发 / AI 协作者 | 完整保留状态机、契约、边界矩阵、ADR 与测试要求 |

### 5.2 目标文案规格（参考样稿）

**`locale/zh.json` 顶部简介（46 字）**：
> 在 DSH 中复用本机已登录的官方 `agy` CLI：保留原生工具与全部模型，联动权限、配额、任务树与单会话诊断。

**`locale/en.json` 顶部简介（103 chars）**：
> Use your local `agy` CLI login inside DSH with native tools, model switching, permissions, quota & Timeline.

**`docs/DETAIL.zh.md` 信息架构（控制在 1 屏）**：
1. **标题与一句话定位**：`Antigravity ACP` + 直接在 DSH 中复用本机已登录的 Google Antigravity CLI（`agy`），无需反代、不读取凭据。
2. **核心功能（4 条，每条 ≤ 1 行）**：
   - 保留 `agy` 原生工具、插件与全部模型（Gemini / Claude / Orchestrator），支持会话内热切模型与思考强度；
   - 联动 DSH `/permission` 预设、Plan 模式、`/compact`、Timeline 任务树与多目录工作区；
   - 普通模型经单一子智能体桥跨模型委派；Orchestrator 保留原生编排；
   - 输入栏提供实时配额、会话级 `agy` 终端沙箱开关、运行进度与单会话诊断恢复。
3. **快速入口（3 行短列表）**：
   - 权限模式：输入框左下角 `/permission` 预设自动生效；
   - `agy` 终端沙箱：输入框左下角 `沙箱` 按钮（按会话独立生效，空闲时可切）；
   - 网络排障：若 Clash TUN 下报区域 400，在插件「设置」中开启「清理代理环境变量」。
4. **前提与已知限制（3–4 条短句）**：
   - 仅支持本机 localhost DSH（`^0.4.0-rc.1`），需预先安装并登录 `agy` CLI；
   - 已开始对话的会话不支持跨供应商强切（请新建会话或通过子智能体委派）；
   - `agy` 暂不支持原地回退（Rewind），Fork 仅支持从最新轮次切分；
   - 涉及 `agy` 原生工具的权限边界以当前所选 `/permission` 与会话沙箱状态为准。

（`docs/DETAIL.md` 与中文版结构严格一一镜像。）

---

## 6. 需求四：对话框展示内容精细化 UI/UX 设计

### 6.1 全场景线框图（方案 B 定稿态）

**改版前（问题状态）**：
```text
┌───────────────────────────────────────────────────────────────────────────┐
│  输入消息…                                                                 │
│                                                                           │
│  [+]  [🛡 完全权限 ⌄]         [○ 5h 27% · 7d 81%] [Orchestrator (Neon) ⌄] [↑] │
└───────────────────────────────────────────────────────────────────────────┘
  ◔ 16 轮 20 步 · 133 tok/s   ⛁ 57.5M tok · 缓存命中 94%   ACP 上下文 183K/1M (17%)   ○ 100%
                                                           ↑ 与右侧重复且圆环撞脸 ↑
```

**改版后 — 场景 1：新建空白会话（首轮前，预选沙箱关闭）**：
```text
┌───────────────────────────────────────────────────────────────────────────┐
│  输入消息…                                                                 │
│                                                                           │
│  [+]  [🛡 完全权限 ⌄]  [▢ 沙箱]    [⚡ 5h 27% · 7d 81%] [Gemini 4 Neon ⌄] [↑] │
└───────────────────────────────────────────────────────────────────────────┘
  (底栏空白无冗余)
```

**改版后 — 场景 2：已绑定空闲正常态（沙箱已开启）**：
```text
┌───────────────────────────────────────────────────────────────────────────┐
│  输入消息…                                                                 │
│                                                                           │
│  [+]  [🛡 完全权限 ⌄]  [▣ 沙箱]    [⚡ 5h 27% · 7d 81%] [Orchestrator ⌄] [↑] │
└───────────────────────────────────────────────────────────────────────────┘
  ◔ 16 轮 20 步 · 133 tok/s   ⛁ 57.5M · 缓存命中 94%   [● ACP]   ○ 17%
```

**改版后 — 场景 3：活跃工具运行态（沙箱芯片锁定）**：
```text
┌───────────────────────────────────────────────────────────────────────────┐
│  输入消息…                                                                 │
│                                                                           │
│  [+]  [🛡 完全权限 ⌄]  [▣ 沙箱(淡)]  [⚡ 5h 27% · 7d 81%] [Orchestrator ⌄] [■] │
└───────────────────────────────────────────────────────────────────────────┘
  ◔ 16 轮 20 步 · 133 tok/s   ⛁ 57.5M · 缓存命中 94%   [● 读取文件 · 8s]   ○ 17%
```

**改版后 — 场景 4：低配额预警态（≤30% 黄 / ≤10% 红）与错误态**：
```text
  输入栏右侧:  [⚡ 5h 27% · 7d 81%]          ← 琥珀黄 (--dsw-alias-state-warn-label)
  底栏状态:    [● ACP · ACP_STALL_TIMEOUT]   ← 告警红 (--dsw-alias-state-error-primary)
```

> **设计分工原则**：原生 DSH `StatsPills` 负责会话轮数/速度/总计费/缓存命中；原生 `ContextMeter` 负责当前上下文占比圆环；插件仅补充原生**没有**的四项信息——**会话沙箱开关**（输入栏左下角）、**配额余量**（输入栏右侧）、**ACP 实时动作/状态与诊断入口**（底栏）、**真实多步计费明细**（消息操作区）。

### 6.2 对话框槽位与 Design Token 总表

| 组件 | 槽位 / 注册键 | 尺寸 / 字体 / 圆角 Token | 主色调 Token | 关键 A11y / 键盘行为 | 显隐规则 |
|---|---|---|---|---|---|
| `ComposerSandboxChip` | `conversation.input.left` · `id: 'antigravity-acp-sandbox'` · `order: 5` | `h:28px` `pad:0 8px` `13/20 medium` `--dsw-radius-sm` | 关：`label-tertiary`；开：`state-business-primary` + `12%` 浅底 | `aria-pressed`、`aria-busy`、`disabled` Tooltip | 仅 Antigravity 且 `canToggleSandbox !== false` |
| `ComposerQuotaPill` | `conversation.input.right` · `id: 'antigravity-acp-quota'` · `order: 3` | `h:28px` `pad:0 8px` `12px tabular-nums` `--dsw-radius-sm` | `>30%`：`label-tertiary`；`11–30%`：`state-warn-label`；`<=10%`：`state-error-primary` | `aria-haspopup="dialog"`、`aria-expanded`、`Escape`/外点关闭 | 仅 Antigravity 会话（含 Hero） |
| `ComposerStatusPill` | `conversation.composer.dock` · `id: 'antigravity-acp-status'` · `order: 20` | `pad:1px 8px` `6px 圆点` `12px tabular-nums` `--dsw-radius-sm` | 在线：`state-success-primary`；活跃：`brand-primary`；提示：`state-warn-label`；错：`state-error-primary` | `aria-haspopup="dialog"`、`aria-expanded`、`Escape`/外点关闭 | 仅 Antigravity 且已有状态或计费记录 |
| `AssistantTurnUsageAction` | `conversation.chat.assistant-actions` · `id: 'antigravity-acp-turn-usage'` · `order: 25` | `h:24px` `pad:0 6px` `12px tabular-nums` `--dsw-radius-sm` | `label-tertiary`（hover `label-secondary`） | `aria-haspopup="dialog"`、`aria-expanded`、`Escape`/外点关闭 | 仅 `performanceUsage === 'detailed'` 且有单轮计费 |

### 6.3 各组件精细规格补充

#### (1) 配额胶囊 `ComposerQuotaPill`
- **图标改造**：移除与 `ContextMeter` 撞脸的 `QuotaRing` 圆环；改为 `14px × 14px` 细线（`strokeWidth: 1.5`）**配额闪电/计量图标**（单色 `currentColor`），彻底区分「剩余额度」与「已用上下文」。
- **预警规则**：取当前可见桶（5h / 7d）的最低剩余百分比 `minPct` 着色（`>30%` 灰 / `11–30%` 黄 / `<=10%` 红）。
- **交互**：悬浮 Tooltip 直接显示精简的各桶重置倒计时；点击展开既有分组配额面板（保留进度条与手动刷新按钮）。

#### (2) 状态胶囊 `ComposerStatusPill`（7 态显示矩阵）

彻底去除空闲态重复的 `ACP 上下文 X/Y (Z%)` 与常驻 `免审批` 噪声文字。触发器统一为「`6px` 状态圆点 + 紧凑标签」：

| 运行状态 | 圆点颜色 / 形态 | 显示文案（中 / 英） | 设计说明 |
|---|---|---|---|
| **活跃：工具执行中** | `--dsw-alias-brand-primary`（呼吸脉动） | `{动作名} · {s}s`（如 `读取文件 · 8s`） | 仅运行中出现的高价值实时反馈 |
| **活跃：思考/生成中** | `--dsw-alias-brand-primary`（呼吸脉动） | `生成中 · {s}s` / `Running · {s}s` | 无具体工具名时的兜底动作 |
| **活跃：压缩上下文** | `--dsw-alias-brand-primary` | `压缩中 · {s}s` / `Compacting · {s}s` | `compaction_update` 期间保持反馈 |
| **活跃：重连自愈** | `--dsw-alias-state-warn-label` | `重连中 · {s}s` / `Reconnecting · {s}s` | 休眠/瞬断自动恢复提示 |
| **空闲：正常** | `--dsw-alias-state-success-primary`（在线）/ `label-tertiary`（未连接） | `ACP`（仅当 `ContextMeter` 无数据且刚压缩时追加 `· 已压缩`） | 零重复、极低存在感；沙箱状态已由左下角芯片直显 |
| **空闲：存在提示** | `--dsw-alias-state-warn-label` | `ACP · 缓存目录` / `ACP · 不支持回退` / `ACP · 结果不明` | 仅异常或需注意态才展开短标签（单次仅显示最高优先级 1 条） |
| **错误态** | `--dsw-alias-state-error-primary` | `ACP · {lastErrorCode}` | 点击直达面板重连/复制诊断 |

#### (3) 「Antigravity 会话面板」Popover（宽度 `340px`，圆角 `--dsw-radius-lg`）

因为沙箱开关已由方案 B 放在输入框左下角，会话面板更加克制紧凑，绝大多数情况下**一屏免滚动**：

```text
┌────────────────────────────────────────────────────────┐
│ Antigravity 会话        [Pro] [默认] [沙箱] [● 在线]    │  ← 顶栏徽标行（沙箱仅开启时只读显示）
├────────────────────────────────────────────────────────┤
│ (仅存在 lastNotice / rewindNotice / error 时显示短横幅) │  ← 条件通知条
├────────────────────────────────────────────────────────┤
│ ┌────────────────────┐  ┌────────────────────────────┐ │
│ │ 当前窗口           │  │ 累计计费                   │ │  ← 2 列 Bento 指标卡
│ │ 183K / 1M     18%  │  │ 57.5M          命中 94%    │ │
│ │ ▓▓▓░░░░░░░░░░░░░░  │  │ ▸ 多步明细 (16 轮)         │ │
│ └────────────────────┘  └────────────────────────────┘ │
├────────────────────────────────────────────────────────┤
│ gemini-4-neon / high · 56 放行 / 0 拒绝 · [免审批]      │  ← 单行摘要（无多余重复开关）
│ [ 重连 ]  [ 探活 ]  [ 复制诊断 ]       (按需: 恢复目录) │  ← 紧凑操作按钮排
└────────────────────────────────────────────────────────┘
```

- **Bento 左卡（当前窗口）**：大号 `tabular-nums` 数值 `used / size` + `5px` 细进度条（`>= 75%` 转琥珀黄并仅在此时显示 1 行短提示 `接近上限，建议 /compact`）。
- **Bento 右卡（累计计费）**：总 token 与缓存命中率；默认折叠 4 行精确明细（未缓存输入 / 缓存读取 / 缓存写入 / 输出），点击 `▸ 多步明细` 展开。
- **权限审计微徽标**：仅当 `permissionBypassed === true` 时在单行摘要末尾展示轻量 `免审批` 微徽标（不再常驻污染底栏）。
- **无 binding 新会话**：隐藏双卡，控制区提示 `发送首条消息后建立会话绑定`。

#### (4) 消息操作区单轮用量 `AssistantTurnUsageAction`
- 保持触发器样式与现有 `detailed` 偏好联动不变。
- 将 Popover 底部 `turnUsageExplain` 从长段落精简为 1 行短注：`多步工具调用累计计费，非当前上下文窗口。`（英文：`Cumulative multi-step billing, not current context window.`）。

#### (5) 旧会话过渡边界
- 升级前产生的历史会话，早期日志内 `assistant/message` 仅记录了未缩放的多步累计 `usage`，在发送升级后**第一轮新消息前**，原生 `ContextMeter` 仍可能显示旧值（如 `100%`）；发出新轮次后，`scaleUsageToContextWindow()` 发射的双 chunk 即自动校准一致。

---

## 7. 精细化四批次交付与验收方案（零发版本地安装）

### 7.1 四批次实施路径

| 批次 | 范围与改动文件 | 交付门禁 |
|---|---|---|
| **Batch 1：Host 契约与会话级沙箱全链路** | `src/host/binding-store.js`（可选 `sandbox`）、`src/host/adapter.js`（`sandboxOverrideBySession`、`effectiveSandbox`、`setSessionSandbox()`、`configMismatch`、Fork 继承）、`src/host/runtime-status.js`（广播 `sandbox`）、`src/host/diagnostics.js`（`GET` 无 binding 返回 `sandbox`/`canToggleSandbox`、`POST setSandbox` 允许新会话及 `409` 保护） | 新增/更新 `tests/diagnostics.test.js`、`tests/permissions-and-subagents.test.js`、`tests/session-fork.test.js` 全部通过 |
| **Batch 2：Client 对话框精细重构与设置收敛** | `src/client/index.js`（注册方案 B `ComposerSandboxChip`、精简 `SettingsSection` 为 1 项开关、`ComposerQuotaPill` 配额图标+三段色阶、`ComposerStatusPill` 7 态矩阵去重 + 4 层 Bento 面板 + 沙箱只读徽标、精简 `AssistantTurnUsageAction` 短注、同步双语字典与样式 Token） | 更新 `tests/client-cleanup.test.js` 与 `tests/observability-and-client.test.js` 全覆盖 5 态芯片、7 态底栏、色阶预警、Bento 折叠与设置项数量 |
| **Batch 3：用户概述瘦身与文档体系闭环** | `docs/DETAIL.zh.md`、`docs/DETAIL.md`、`locale/zh.json`、`locale/en.json`、`package.json`（仅评估/精简 `description`，**版本号严格锁定 `0.4.0-rc.1.3`**）；回填 `docs/DESIGN.md`、`04-*`、`05-*`、`STANDARDS.md`，将本文档 `status` 改为 `active` | `scripts/check.mjs` 链接、隐私路径、locale/detail 体积检查全部零报错 |
| **Batch 4：零发版本地打包、安装与交付核验** | 按下方 §7.2 流水线执行快照 → `npm run check` → `npm pack` → 桌面端内置 `pnpm` 安装 → 磁盘产物核验 | 输出快照路径、`.tgz` 路径、安装校验结果及回滚命令 |

### 7.2 Batch 4 本地打包安装标准流水线

1. **自动化门禁**（在插件仓根目录）：
   - `npm run check && git diff --check`（必须 `CHECK PASSED` 且全量单测 0 fail / 0 skipped）；
   - 核验 `package.json` 的 `version` 仍为 `0.4.0-rc.1.3`（绝不 `npm publish`、绝不打 tag）。
2. **拍配置快照**：
   - 执行 `~/global-workspace/scripts/snapshot-dsh.sh` 并记录快照目录供一键回滚。
3. **打包本地产物**：
   - `npm pack --pack-destination <dsh-workspace>/state/local-packs`，重命名附带 `-local-<timestamp>.tgz`；
   - `tar -tzf` 检查包内容包含全部 `src/`、`docs/`、`locale/`、`cordis.patch.yml`、`icon.svg`、`package.json`，且 **不含** `tests/`。
4. **使用桌面端内置运行时安装**：
   - 设置 `DSH_DESKTOP_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"` 调用桌面端内置 `node` + `pnpm.mjs v11.28.5` 对 `~/.dsh/profiles/desktop` 执行 `add <local-tgz>`（不修改 `dsh.profile.bundles`，确保供应链策略校验通过）。
5. **磁盘产物静态核验**：
   - 对已安装目录执行 `node --check`（`src/host/index.js`、`src/client/index.js` 等关键入口）；
   - `grep` 核验新符号存在（`antigravity-acp-sandbox`、`setSandbox`、无设置页旧开关残留）；
   - 校验 `~/.dsh/profiles/desktop/package.json` 合法且 `dsh.profile.bundles` 保留 `@pianner/dsh-antigravity-acp`。
6. **生效方式**：
   - **不在活跃回合内强杀宿主进程**（避免中断正在执行的对话回复）；交付后提示用户执行 `Cmd+Q` 完全退出并重新打开 DeepSeek Harness，让 Host ESM 模块与 Client UI 同步加载新版。
   - **HMR 延迟重载窗口期风险（2026-12-29 事故复盘，MUST 遵守）**：外部覆盖 `node_modules/@pianner/dsh-antigravity-acp` 后，只要未重启桌面端，磁盘变更即处于「待触发」状态；此时任何写入 `cordis.patch.yml` 的操作（如切换模型/思考强度）都会在 Chokidar `awaitWriteFinish` 稳定窗口后触发 `reconcileProfile()`，使宿主热重载整个插件并执行旧 `adapter.dispose()`，**4ms 内连带终止所有活跃会话**（`ACP_DISCONNECTED`）。因此步骤 4 完成后 **MUST NOT** 继续跑其他会话或切换模型/思考强度，应立刻 `Cmd+Q` 重开桌面端再验收；若发现窗口期已触发 HMR，Client UI 仍需刷新窗口或重开以与 Host 同步。

### 7.3 实机端到端验收清单（用户重开桌面端后核对）

| 编号 | 验收项 | 预期表现 |
|---|---|---|
| **1** | 插件「设置」页 | 仅显示 `清理代理环境变量` 1 项开关 + 配额摘要，不再出现 `启用 agy 沙箱` 与 `跳过 agy 权限确认（危险）` |
| **2** | 插件「概述」页 | 约 1 屏以内，无内部函数名/常量/看门狗秒数/旧设置页诊断描述；插件列表顶部简介单行显示 |
| **3** | 非 Antigravity 会话隔离 | 切换至 DeepSeek 等非 ACP 模型时，输入框左下角 `沙箱` 芯片、右上配额、底栏 `● ACP` 全部零显示 |
| **4** | 新会话首轮前沙箱预选 | 空白 Antigravity 会话可点击左下角 `沙箱` 开启（高亮），发首轮后保持开启并写入 binding |
| **5** | 运行中沙箱锁定 | 回合生成期间 `沙箱` 芯片呈禁用态并提示「回合运行中暂不可切换」，底栏切换为 `● {动作} · {s}s` |
| **6** | 空闲态沙箱无损切换 | 空闲点击切换 `沙箱` 后，下一轮继续同一 `agySessionId` 对话不丢上下文，且其他会话不受影响 |
| **7** | 底栏去重与配额区分 | 配额为细线闪电/计量图标（≤30% 黄 / ≤10% 红）；底栏空闲仅 `● ACP`，不再重复出现 `ACP 上下文 ...` 与 `免审批` |
| **8** | Bento 会话面板与历史校准 | 点开 `● ACP` 显示「当前窗口 / 累计计费」2 列卡片（明细默认折叠、沙箱开启时顶栏显示只读 `沙箱` 微徽标）；旧会话发完 1 轮新消息后右侧 `ContextMeter` 百分比与左卡一致 |

### 7.4 一命令回滚预案

如需退回上一版本（或 npm `0.4.0-rc.1.3`），将 Batch 4 步骤 2 记录的快照目录中 `package.json` 与 `pnpm-lock.yaml` 覆盖回 `~/.dsh/profiles/desktop/`，使用桌面端内置 `node` + `pnpm.mjs` 执行 `install`，再 `Cmd+Q` 重开桌面端即可零损失恢复。

---

## 8. 已锁定决策记录

| 决策项 | 最终结论 | 锁定日期 |
|---|---|---|
| 会话级 `agy` 沙箱 UI 放置位置 | **方案 B**：常驻 `conversation.input.left`（`id: 'antigravity-acp-sandbox'`，`order: 5`）；会话面板仅只读展示 `沙箱` 徽标 | 2026-12-29 |
| `跳过 agy 权限确认（危险）` 去留 | **移除 UI 开关**，完全跟随输入框 DSH `/permission`；保留底层 YAML 键兼容显式 `false` 硬锁 | 2026-12-29 |
| 插件全局设置页保留项 | 仅保留 `清理代理环境变量`（`stripHostProxyEnv`）1 项 | 2026-12-29 |
| 交付方式 | 保持 `0.4.0-rc.1.3` 不发版，按 Batch 1–4 完成并本地打包安装到桌面端 profile | 2026-12-29 |
