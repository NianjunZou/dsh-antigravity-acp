# Antigravity ACP

在 DeepSeek Harness（DSH）中直接复用本机已登录的 Google Antigravity CLI（`agy`），无需反代、不读取凭据。

## 核心功能

- 保留 `agy` 原生工具、插件与全部模型（Gemini / Claude / Orchestrator），支持会话内热切模型与思考强度；
- 联动 DSH `/permission` 预设、Plan 模式、`/compact`、Timeline 任务树与多目录工作区；
- 普通模型经单一子智能体桥跨模型委派；Orchestrator 编排器默认收敛 Planner + Executor 双阶段闭环（可切换子智能体策略），支持双轨上下文/KV 缓存实时监测与可折叠交接卡片；
- 输入栏提供实时配额、会话级 `agy` 终端沙箱开关、运行进度与单会话诊断恢复。

## 快速入口

- 权限模式：输入框左下角 `/permission` 预设自动生效；
- `agy` 终端沙箱：输入框左下角 `沙箱` 按钮（按会话独立生效，空闲时可切）；
- 网络排障：若 Clash TUN 下报区域 400，在插件「设置」中开启「清理代理环境变量」。

## 前提与限制

- 仅支持本机 localhost DSH（`^0.4.0-rc.1`），需预先安装并登录 `agy` CLI；
- 已开始对话的会话不支持跨供应商强切（请新建会话或通过子智能体委派）；
- `agy` 不支持原地回退（DSH 回退按钮与 `/rewind`、`/undo` 在 Antigravity ACP 会话下自动禁用），Fork 仅支持从最新轮次切分；
- 涉及 `agy` 原生工具的权限边界以当前所选 `/permission` 与会话沙箱状态为准。
