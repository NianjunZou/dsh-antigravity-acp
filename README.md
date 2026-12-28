# @pianner/dsh-antigravity-acp

Native Google Antigravity CLI (`agy acp`) integration bundle for DeepSeek Harness `^0.4.0-rc.1`.

专为 **DeepSeek Harness (DSH)** 打造的 **`agy acp` 专精轻量插件（`v0.4.0-rc.1.3`）**：通过官方 `agy acp`（JSON-RPC stdio）复用本机登录态与原生工具/技能，提供非阻塞 SWR 模型目录、合盖休眠自愈与双段看门狗、DSH 0.4 多目录工作区（`additionalDirectories`）与文件附件透传（`resource_link`）、DSH 原生 `/permission` 动态权限裁决、DSH fork 到 agy `session/fork` 的会话分叉、优雅 `session/close` 回收、agy 原生命令目录与计划只读卡片、默认开启（可关）的 `--dangerously-skip-permissions` agy 免审批、One-Context 全模型 `dsh_subagents` 桥（Eager 预加载 + ACP `_meta.antigravity.systemPrompt.append` 引导，保留 Orchestrator 原生编排）、SWR 配额胶囊、零侵入运行态/真实用量统计，以及思考分段、原生质感工具行与容错时间线交错呈现。

## 版本与 DSH 兼容

版本号沿用 `<基准 DSH 版本>.<插件迭代号>`，同时 `engines.dsh` 与 DSH `peerDependencies` 声明 `^0.4.0-rc.1` 以自动容错 `0.4.x` 小版本升级：

| 基准 DSH 版本 | 兼容范围（`engines.dsh`） | 本插件版本 |
|---|---|---|
| `0.4.0-rc.1` | `^0.4.0-rc.1`（覆盖 `0.4.x`） | `0.4.0-rc.1.3` |

- 同一基准线上的插件修复/改进递增最后一段：`0.4.0-rc.1.2`、`0.4.0-rc.1.3` …
- 跨 DSH minor 线（如 `0.5.0`）时须按升级规范核验契约后再发布对应新版本。

## 安装与预发布版本更新（npm）

- **首次安装**：在 DSH 中打开 **插件 → 添加插件**，输入 `@pianner/dsh-antigravity-acp`（或显式指定版本 `@pianner/dsh-antigravity-acp@0.4.0-rc.1.3`），点击 **安装** 并启用。
- **在 DSH 中查看并更新预发布版本（RC / Alpha）**：
  1. 通过 npm 安装后，打开 **插件 → 已安装 → Antigravity ACP → 版本信息**；
  2. 点击 **重新检查**；当 npm 存在比当前已装版本更新的预发布版本时，列表会自动显示 **显示预发布版本** 勾选框；
  3. 勾选后即可查看所有兼容当前 DSH 的 RC / Alpha 版本并一键更新（注：本地目录、`.tgz` 或 Git 安装不会展示 npm 版本列表）。
- **npm 频道约定（`dist-tags`）**：
  - `latest`：当前推荐稳定安装版本；
  - `next`：RC 预发布通道（`*-rc.*`，当前指向 `0.4.0-rc.1.3`）；
  - `alpha`：Alpha 尝鲜通道（`*-alpha.*`）。

## Documentation

- Developer & AI Agent Guide: [AGENTS.md](AGENTS.md)
- Documentation Map: [docs/README.md](docs/README.md)
- Master System Design Document: [docs/DESIGN.md](docs/DESIGN.md)
  - [01 — Protocol, Sleep-Wake Self-Heal & Watchdog](docs/design/01-protocol-and-lifecycle.md)
  - [02 — Storage, Two-Phase Cursor, Multi-Dir, Fork/Rewind & Takeover](docs/design/02-session-cursor-and-recovery.md)
  - [03 — SWR Model Catalog, Effort Tolerance & Family Guard](docs/design/03-catalog-and-model-routing.md)
  - [04 — DSH Permissions, Loopback MCP Bridges & Orchestrator](docs/design/04-permissions-and-mcp-bridges.md)
  - [05 — Observability, Bounded Activity Snapshots & Zero-Intrusion UI](docs/design/05-observability-and-client-ui.md)
- Host & ACP External Contracts: [docs/CONTRACTS.md](docs/CONTRACTS.md)
- Engineering Compliance & Upgrade Standards: [docs/STANDARDS.md](docs/STANDARDS.md)
- Plugin Manager Details: [docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.zh.md](docs/DETAIL.zh.md)
- Changelog: [CHANGELOG.md](CHANGELOG.md)

## Acknowledgements

- Primary architectural reference: [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native) (MIT License) — native append-only ACP session lifecycle, dual usage projections, streaming `file://` link rewriter, and scoped `/compact`.
- Ecosystem references: [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter), [`dsh-bundle-antigravity-acp`](https://github.com/AlaIchhe/dsh-antigravity-acp), and `dsh-connect-workbuddy` — see [docs/DESIGN.md](docs/DESIGN.md).

## Verification

```sh
npm ci
npm run check
```
