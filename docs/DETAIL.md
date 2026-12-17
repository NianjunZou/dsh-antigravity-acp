# Antigravity ACP

Use your existing local Google Antigravity CLI (`agy`) login directly inside DeepSeek Harness (DSH) without reverse proxies or credential duplication.

## Key capabilities

- **Native Antigravity Agent**: Retains `agy`-native tools, plugins (such as `agy-fast`), and rules without injecting DSH's full skill catalog or replaying history.
- **Non-blocking SWR model catalog**: Serves disk-cached `lastGoodCatalog` in 0ms (with a `Cached` badge when stale), refreshes in the background via `llm/models-updated`, caps cold-start wait at 2.5s, and sorts models by family (Gemini → Claude → Orchestrator).
- **In-session ACP model & effort switching**: Exposes all models published by `agy acp` with accurate per-model reasoning levels and automatic fallback (`xhigh -> high`, or omitted for Orchestrator).
- **Sleep-wake self-heal & two-stage watchdog**: Detects clock drift (`>25s`), protects active turns with 20s first-activity / 120s stall watchdogs (paused during human approvals and active MCP bridge calls), auto-heals zero-activity failures once, and bounds teardown with `forceTerminate()` so hot-reload never deadlocks.
- **DSH-native `/permission` presets**: Dynamically enforces `danger-full-access`, `read-only`, `workspace-write`, and `auto` in `onPermission` with zero process restarts, strictly preserving `approvalPolicy === 'never'` fail-closed semantics and `$/cancel_request` propagation.
- **Curated DSH tool bridge & unified `dsh_subagents`**: Exposes non-overlapping DSH tools (UI cards, Timeline, Session Search, OpenIDEA) through DSH's own approval/sandbox pipeline while always mounting `dsh_subagents` for any registered DSH model with structured `executionSummary` handoff.
- **Zero-intrusion observability & scoped `/compact [focus]`**: Filters `interaction_<hex8>` placeholders, keeps reasoning clean, emits only single billed usage chunks so DSH's native `usage` pill reflects true cache-hit rates, and streams live tool progress & context `used/size` (updated immediately after `/compact [focus]`) to the composer dock status pill.

## Limitations

- Requires DSH `>=0.3.0-rc.2 <0.4.0-0`, Node.js `>=22.19`, and a pre-authenticated `agy` CLI (`>=1.5.28`).
- Cross-provider model switching inside a committed session is locked at `agent/pre-step` (restoring only the current session's selection without mutating global defaults); use `dsh_subagents` or start a new Session to switch families.
- Runs strictly on localhost DSH deployments and never manages OAuth tokens or proxies Google APIs directly.
