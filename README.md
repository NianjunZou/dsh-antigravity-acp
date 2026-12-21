# @pianner/dsh-antigravity-acp

Native Google Antigravity CLI (`agy acp`) integration bundle for DeepSeek Harness `0.3.0-rc.4`.

专为 **DeepSeek Harness (DSH)** 打造的 **`agy acp` 专精轻量插件（`v0.3.0-rc.4.1`）**：通过官方 `agy acp`（JSON-RPC stdio）复用本机登录态与原生工具/技能，提供非阻塞 SWR 模型目录、合盖休眠自愈与双段看门狗、DSH 原生 `/permission` 动态权限裁决、DSH fork 到 agy `session/fork` 的会话分叉、agy 原生命令目录与计划只读卡片、默认开启（可关）的 `--dangerously-skip-permissions` agy 免审批、单一 `dsh_subagents` 全模型路由、SWR 配额胶囊、零侵入运行态/真实用量统计，以及会话内只读的 ACP 工具活动记录。

## 版本与 DSH 兼容

版本号跟随 DSH 的完整版本（含预发布后缀），最后一段是插件自己的迭代号：

| DSH 版本 | 本插件版本 |
|---|---|
| `0.3.0-rc.4` | `0.3.0-rc.4.1` |

- 插件 `0.3.0-rc.4.1` **仅适用于 DSH `0.3.0-rc.4`**（`engines.dsh` 是精确值）。
- 同一 DSH 版本上的插件修复/改进递增最后一段：`0.3.0-rc.4.2`、`0.3.0-rc.4.3` …
- DSH 升级到 `0.3.0-rc.5` 等新版本时，安装对应新版本的插件；不要跨 DSH 版本套用。
- 旧编号 `0.1.0` / `0.2.0` 是采用本规则之前的历史版本（实际也面向 DSH `0.3.0-rc` 线），仅作历史记录。

## Documentation

- Developer & AI Agent Guide: [AGENTS.md](AGENTS.md)
- Docs Index (Human + Agent Hub): [docs/README.md](docs/README.md)
- Capabilities & Limitations (Marketplace): [docs/DETAIL.md](docs/DETAIL.md)
- Requirements & Product Constraints: [docs/01-REQUIREMENTS.md](docs/01-REQUIREMENTS.md)
- ACP Ecosystem Comparison & ADRs: [docs/02-ECOSYSTEM-AND-ADR.md](docs/02-ECOSYSTEM-AND-ADR.md)
- DSH `0.3.0-rc.4` & ACP Contracts: [docs/03-DSH-CONTRACTS.md](docs/03-DSH-CONTRACTS.md)
- v0.2 Architecture & Module Design: [docs/04-ARCHITECTURE-v0.2.md](docs/04-ARCHITECTURE-v0.2.md)
- v0.1 → v0.2 Audit Archive: [docs/05-AUDIT-v0.1-TO-v0.2.md](docs/05-AUDIT-v0.1-TO-v0.2.md)
- v0.2 Implementation & Verification Plan: [docs/06-IMPLEMENTATION-AND-VERIFICATION.md](docs/06-IMPLEMENTATION-AND-VERIFICATION.md)
- Changelog & Host Compatibility: [CHANGELOG.md](CHANGELOG.md)

## Acknowledgements

- Primary architectural reference: [`vaspike/dsh-antigravity-native`](https://github.com/vaspike/dsh-antigravity-native) (MIT License) — native append-only ACP session lifecycle, dual usage projections, streaming `file://` link rewriter, and scoped `/compact`.
- Ecosystem references: [`@zaimokuza/dsh-acp-adapter`](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter), [`dsh-bundle-antigravity-acp`](https://github.com/AlaIchhe/dsh-antigravity-acp), and `dsh-connect-workbuddy` — see [docs/02-ECOSYSTEM-AND-ADR.md](docs/02-ECOSYSTEM-AND-ADR.md).

## Verification

```sh
npm ci
npm run check
```
