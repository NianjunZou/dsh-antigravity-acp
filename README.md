# @pianner/dsh-antigravity-acp

Native Google Antigravity CLI (`agy acp`) integration bundle for DeepSeek Harness (`>=0.3.0-rc.2 <0.4.0-0`).

专为 **DeepSeek Harness (DSH)** 打造的 **`agy acp` 专精轻量插件（`v0.2.0`）**：通过官方 `agy acp`（JSON-RPC stdio）复用本机登录态与原生工具/技能，提供非阻塞 SWR 模型目录、合盖休眠自愈与双段看门狗、DSH 原生 `/permission` 动态权限裁决、单一 `dsh_subagents` 全模型路由、SWR 配额胶囊与零侵入运行态/真实用量统计。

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
