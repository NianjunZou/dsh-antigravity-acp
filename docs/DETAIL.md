# Antigravity ACP

Use your local, already signed-in Google Antigravity CLI (`agy`) directly inside DeepSeek Harness (DSH) — no reverse proxy, no credential copying.

## Key features

- Keep `agy`-native tools, plugins, and all models (Gemini / Claude / Orchestrator), with in-session model and reasoning-effort switching;
- Follow DSH `/permission` presets, Plan mode, `/compact`, Timeline task trees, and multi-directory workspaces;
- Ordinary models delegate across models via one subagent bridge; Orchestrator models run a focused Planner + Executor dual-track loop with configurable subagent policy (restrict native black-box subagents by default), live phase & KV-cache tracking, and collapsible handoff cards;
- The composer shows live quota, a per-session `agy` terminal sandbox toggle, running progress, and single-session diagnostics recovery.

## Quick start

- Permissions: select a `/permission` preset at the bottom left of the input bar;
- `agy` terminal sandbox: click `Sandbox` at the bottom left (per-session, toggleable while idle);
- Network troubleshooting: enable "Strip inherited proxy env vars" in plugin Settings for Clash TUN region 400 errors.

## Requirements & limitations

- Localhost DSH (`^0.4.0-rc.1`) only; requires a pre-installed and logged-in `agy` CLI;
- Cross-provider switching inside a started conversation is blocked (start a new Session or delegate via a subagent);
- `agy` does not support in-place rewind (DSH rewind buttons and `/rewind`/`/undo` are disabled on Antigravity ACP sessions); forking is only supported from the latest turn;
- Permission boundaries for native `agy` tools follow the current `/permission` preset and session sandbox state.
