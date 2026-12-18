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
- **Read-only ACP tool activity in the transcript**: Merges `tool_call` / `tool_call_update` into bounded snapshots (status, input/output summaries, diff paths, terminal/session references, durations) and records them as `plugin:antigravity-acp/tool-activity` log-only (`ignorable`) session events. A self-owned `antigravity-tool-activity` conversation node renders collapsible read-only rows; unfinished calls at turn end show as interrupted. It never emits a `tool-call` stream chunk, never enters the model context, and does not shadow DSH's native `tool-call` node.

## Limitations

- Requires DSH `0.3.0-rc.4`, Node.js `>=22.19`, and a pre-authenticated `agy` CLI (`>=1.5.28`).
- **Version policy** (mirrors `@zaimokuza/dsh-acp-adapter`): the plugin version is the exact DSH version (including the `rc.N` suffix) plus a plugin iteration number — e.g. DSH `0.3.0-rc.4` → plugin `0.3.0-rc.4.1`. `engines.dsh` and the DSH peerDependencies pin that exact host version; plugin fixes on the same host version bump the last segment (`0.3.0-rc.4.2`). `0.1.x`/`0.2.x` are legacy independent numbers.
- Cross-provider model switching inside a committed session is locked at `agent/pre-step` (restoring only the current session's selection without mutating global defaults); use `dsh_subagents` or start a new Session to switch families.
- Runs strictly on localhost DSH deployments and never manages OAuth tokens or proxies Google APIs directly.
- DSH rewind is **not supported** for Antigravity-bound sessions: it only masks the DSH transcript and cannot reverse the agy context. The plugin re-anchors the binding cursor to keep the same agy session usable and shows an "Antigravity ACP does not support rewind" notice in the composer status pill; the agy context itself is not rewound.
- Legacy Antigravity ACP sessions from other plugins (e.g. `@zaimokuza/dsh-acp-adapter`) are detected by reading the old sidecar bindings read-only. The first takeover asks for confirmation once (a shell overlay); after confirming, the session is switched to Antigravity ACP and can continue with the original agy session without further prompts. No setting.

- **Reasoning effort tolerance**: DSH validates a Session's persisted `reasoningEffort` against the metadata returned by `adapter.prepareCall()` before `stream()` runs. On a mismatch DSH throws `UNSUPPORTED_REASONING_EFFORT` after the inbox claim has been settled, so the user's message is swallowed. `resolveModel()` (picker) stays exact per model; `prepareCall()` widens the dispatch metadata via `withDispatchCompatibleReasoning` (real efforts ∪ low/medium/high/xhigh/max/minimal/off), and `applySelection` degrades to a thought level the live agy session actually offers (max/minimal/off are mapped). Legacy takeover also validates/degrades a copied effort against the current catalog. There is no manual "Recheck ACP" button.
