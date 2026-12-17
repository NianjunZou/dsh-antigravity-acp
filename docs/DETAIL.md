# Antigravity ACP

Use your existing local Google Antigravity CLI (`agy`) login directly inside DeepSeek Harness (DSH) without reverse proxies or credential duplication.

## Key capabilities

- **Native Antigravity Agent**: Retains `agy`-native tools, plugins (such as `agy-fast`), and rules without injecting DSH's full skill catalog or replaying history.
- **In-session ACP model switching**: Exposes all models published by `agy acp` (Gemini 4 Neon / Carbon / Hydrogen, Orchestrator variants, Claude Opus 5.5 / Sonnet 5.5) with accurate per-model reasoning levels and automatic fallback when switching models mid-session.
- **Curated DSH tool bridge**: One-click loopback HTTP MCP bridge exposing DSH-exclusive tools (UI cards, Timeline, Session Search, OpenIDEA, Subagent Routes) while permanently blocking overlapping file/shell/search/skill tools. All bridged DSH tools execute through DSH's own approval and sandbox pipeline.
- **All-model subagent routing**: Works seamlessly with `dsh-subagent-routes` and provides a built-in fallback `dsh_subagents` bridge supporting any registered DSH provider/model with host depth limits.
- **Subagent entry**: A main Session may delegate to an `antigravity-acp/*` model (subagent task messages are treated as its prompt even though their `source.kind` is `agent-message`). Root Sessions without a binding may still only switch into Antigravity ACP as a brand new Session with one human prompt.
- **SWR quota pill & true cache-hit telemetry**: Uses official `agy usage --json` with stale-while-revalidate disk+memory caching (zero empty CLI sessions), plus dual session projections showing true cumulative tokens, weighted cache-hit ratio, per-turn breakdown, and accurate context meter occupancy.
- **Streaming `file://` rewrite & scoped `/compact`**: Rewrites `file://` Markdown links to local DSH preview paths and forwards `/compact` to `agy` on Antigravity sessions.

## Limitations

- Requires DSH `>=0.3.0-rc.2 <0.4.0-0`, Node.js `>=22.19`, and a pre-authenticated `agy` CLI (`>=1.5.28`).
- Cross-provider model switching inside the same committed session is locked to preserve clean context boundaries; use subagents to consult external DSH models mid-task.
- Model-family lock is binary: Antigravity ACP vs all DSH-native providers (each family switches freely inside itself). Switching can only happen before the Session has started; afterwards the plugin restores the previous selection and shows an immediate composer notice.
- This plugin never manages OAuth tokens or proxies Google APIs directly.
