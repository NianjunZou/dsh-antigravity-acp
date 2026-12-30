import { isOrchestratorModel } from './catalog.js'
import { DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY, ORCHESTRATOR_SUBAGENT_POLICIES } from './config.js'

const NATIVE_SUBAGENT_FORBIDDEN_TOOLS = '`invoke_subagent`, `define_subagent`, `manage_subagents`, `run_workflow`, `swarm`'

export const ORCHESTRATOR_RESTRICT_SYSTEM_PROMPT_APPEND = [
  'DSH Orchestrator Execution Policy:',
  '- You are running inside an Antigravity Orchestrator (Planner + Executor) loop managed by DeepSeek Harness.',
  `- Complete codebase research, edits, builds, and verification directly within the two-phase Planner <-> Executor loop. Do NOT call Antigravity built-in ${NATIVE_SUBAGENT_FORBIDDEN_TOOLS}.`,
  '- Exceptions (allowed only when strictly needed): (1) the user explicitly asks to spawn/launch a subagent or swarm; or (2) a task strictly requires a dedicated built-in capability such as `browser`, `image-generator`, or read-only bulk screenshot/image auditing to protect prompt cache.',
  '- Keeping work inside the Planner <-> Executor loop preserves DSH observability and avoids hidden quota burn or KV-cache thrashing.',
].join('\n')

export const ORCHESTRATOR_DSH_BRIDGE_SYSTEM_PROMPT_APPEND = [
  'DSH Orchestrator + Unified Subagent Policy:',
  '- You are running inside an Antigravity Orchestrator (Planner + Executor) loop managed by DeepSeek Harness.',
  `- Do NOT call Antigravity built-in ${NATIVE_SUBAGENT_FORBIDDEN_TOOLS}; internal Antigravity subagents are hidden from DSH and cannot be resumed from DSH.`,
  '- Keep routine codebase research, edits, builds, and verification inside the Planner <-> Executor loop — do NOT use subagents to replace the Executor.',
  '- Only when a subtask genuinely needs an independent, resumable DSH Session or a cross-family model (e.g. DeepSeek / non-Orchestrator model), delegate via `dsh_subagents` (`mcp_dsh_subagents_list_dsh_models`, `mcp_dsh_subagents_start_subagent`, `mcp_dsh_subagents_send_subagent_message`, `mcp_dsh_subagents_subagent_status`).',
].join('\n')

export function normalizeOrchestratorSubagentPolicy(policy) {
  return typeof policy === 'string' && ORCHESTRATOR_SUBAGENT_POLICIES.includes(policy)
    ? policy
    : DEFAULT_ORCHESTRATOR_SUBAGENT_POLICY
}

/**
 * Resolve subagent bridge mounting and system prompt injection for a session.
 * Non-Orchestrator models keep the standard DSH One-Context subagent bridge.
 * Orchestrator models honor `orchestratorSubagentPolicy`:
 *  - 'restrict' (default): omit dsh_subagents + inject strict anti-black-box prompt
 *  - 'dsh-bridge': mount dsh_subagents + inject Executor-first & DSH-bridge prompt
 *  - 'native': legacy behavior (omit dsh_subagents, no extra prompt append)
 */
export function resolveOrchestratorSessionPolicy({ model, policy } = {}) {
  if (!isOrchestratorModel(model)) {
    return {
      isOrchestrator: false,
      policy: 'none',
      mountDshSubagents: true,
      systemPromptAppend: undefined,
      useBridgePrompt: true,
    }
  }
  const normalized = normalizeOrchestratorSubagentPolicy(policy)
  if (normalized === 'dsh-bridge') {
    return {
      isOrchestrator: true,
      policy: 'dsh-bridge',
      mountDshSubagents: true,
      systemPromptAppend: ORCHESTRATOR_DSH_BRIDGE_SYSTEM_PROMPT_APPEND,
      useBridgePrompt: false,
    }
  }
  if (normalized === 'native') {
    return {
      isOrchestrator: true,
      policy: 'native',
      mountDshSubagents: false,
      systemPromptAppend: undefined,
      useBridgePrompt: false,
    }
  }
  return {
    isOrchestrator: true,
    policy: 'restrict',
    mountDshSubagents: false,
    systemPromptAppend: ORCHESTRATOR_RESTRICT_SYSTEM_PROMPT_APPEND,
    useBridgePrompt: false,
  }
}
