# Contributing to `@pianner/dsh-antigravity-acp`

感谢参与 `@pianner/dsh-antigravity-acp` 开发。请遵循以下工程规范与校验流程。

## 本地开发环境

- Node.js `>=22.19`（Pure ESM，零构建直跑 `src/`）
- 目标宿主与协议：DeepSeek Harness `^0.4.0-rc.1`、官方 `agy acp >=1.5.28`
- 安装测试依赖：`npm ci`
- 本地链接到 DSH：在 DSH「插件 → 添加插件」选择本仓库根目录即可（请勿手工修改 profile 的 `package.json`）。

## 提交前门禁（Definition of Done）

所有代码与文档改动在提交前必须全部通过以下检查：

```sh
npm run check
npm test
npm pack --dry-run --ignore-scripts
```

- 契约、Client 边界、文档完整性、相对链接与防泄漏门禁由 [scripts/check.mjs](scripts/check.mjs) 自动守卫。
- 变更设计或行为时，请按 [docs/STANDARDS.md](docs/STANDARDS.md) 同步更新对应文档与 [CHANGELOG.md](CHANGELOG.md)。

## 提交信息规范

采用 Conventional Commits：`<type>(<scope>): <imperative summary>`（例如 `fix(acp): preserve session sandbox across reconnect`），配合正文说明 What / Why / Verification。
