import { randomUUID } from 'node:crypto'
import { bridgeCallSnapshot } from './acp-snapshots.js'
import { openLoopbackMcpServer } from './loopback-mcp-server.js'
import { isSubagentSession } from './model-utils.js'

const MCP_NAME = 'dsh_tools'
const MAX_RESULT_CHARS = 32 * 1024
const MAX_CATALOG_BYTES = 16 * 1024
const MAX_CONCURRENT_CALLS = 8
const SOFT_CALL_TIMEOUT_MS = 165_000

const ALWAYS_LOAD_TOOLS = new Set([
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
])

export const DSH_TIMELINE_SYSTEM_PROMPT_APPEND = [
  'DSH Timeline Task Planning Policy:',
  '- DSH Timeline is enabled for this session. Before substantive multi-step work (3+ distinct steps, multi-file changes, or long-running tasks), start or reuse a task tree with `mcp_dsh_tools_timeline_tree` and record checkable tasks with `mcp_dsh_tools_timeline_tasks` — do NOT rely solely on Antigravity built-in `update_steps`, which is not synced to DSH Timeline.',
  '- Update leaf status/progress via `mcp_dsh_tools_timeline_tasks` at meaningful checkpoints as you work, preserving completed work. Before giving your final answer on planned work, save final progress and call `mcp_dsh_tools_timeline_pull` to verify no eligible tasks remain.',
  '- In Orchestrator / plan-execute workflows, include Timeline tree creation and checkpoint updates in the execution plan so the execution phase tracks progress in DSH Timeline.',
  '- If you receive a Timeline priority (P0), pause/continue, or user discussion notice, inspect details via `dsh_tools` (`timeline_read`) if needed and save replies with `timeline_reply`.',
].join('\n')

/**
 * Tools that overlap Antigravity native tools or bypass DSH/Antigravity boundaries
 * and are permanently excluded from the curated DSH bridge.
 */
export const PERMANENT_BLOCKLIST = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'read_image',
  'glob',
  'grep',
  'bash',
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_list',
  'terminal_close',
  'terminal_signal',
  'web_search',
  'web_fetch',
  'skill',
  'subagent',
  'subagent_fork',
  'list_subagent_routes',
  'delegate_with_choice',
  'list_agents',
  'send_message',
  'interrupt_agent',
  'wait_agent',
  'enter_worktree',
  'exit_worktree',
  'run_code',
])

export const TOOL_GROUP_MATCHERS = [
  name => name === 'render_ui' || name === 'validate_dsh_ui' || name === 'present',
  name => name.startsWith('timeline_') || name === 'create_goal' || name === 'update_goal' || name === 'get_goal',
  name => name.startsWith('session_') || name.startsWith('antigravity_'),
  name => name === 'openidea' || name === 'cordis_inspect',
  name => name === 'plugin_manager' || name.startsWith('schedule_'),
  name => name === 'mcp__playwright__load_tools',
]

const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'description', 'default', 'oneOf', 'anyOf', 'allOf',
  'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
])

function sanitizeSchemaNode(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return { type: 'object' }
  if (Array.isArray(node)) return node.slice(0, 32).map(item => sanitizeSchemaNode(item, depth + 1))
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_SCHEMA_KEYS.has(key) || value === undefined) continue
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = sanitizeSchemaNode(propSchema, depth + 1)
      }
      out.properties = props
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = sanitizeSchemaNode(value, depth + 1)
    } else if ((key === 'oneOf' || key === 'anyOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.slice(0, 16).map(item => sanitizeSchemaNode(item, depth + 1))
    } else if (key === 'description' && typeof value === 'string') {
      out.description = value.length > 320 ? `${value.slice(0, 319)}…` : value
    } else {
      out[key] = value
    }
  }
  if (depth === 0 && out.type !== 'object') out.type = 'object'
  return out
}

export function selectBridgedTools(allDefinitions) {
  const defs = Array.isArray(allDefinitions) ? allDefinitions : []
  const ptcRootDetected = defs.length === 1 && defs[0]?.name === 'run_code'
  if (ptcRootDetected) return { tools: [], ptcRootDetected: true }

  const matched = []
  for (const def of defs) {
    const name = def?.name
    if (typeof name !== 'string' || !name) continue
    if (PERMANENT_BLOCKLIST.has(name)) continue
    if (TOOL_GROUP_MATCHERS.some(matcher => matcher(name))) matched.push(def)
  }

  matched.sort((a, b) => a.name.localeCompare(b.name))

  const selected = []
  let totalBytes = 0
  for (const def of matched) {
    const rawDesc = typeof def.description === 'string' ? def.description.trim() : ''
    const entry = {
      name: def.name,
      description: rawDesc.length > 420 ? `${rawDesc.slice(0, 419)}…` : rawDesc,
      inputSchema: sanitizeSchemaNode(def.parameters ?? { type: 'object' }),
      ...(ALWAYS_LOAD_TOOLS.has(def.name) ? { _meta: { 'antigravity/alwaysLoad': true } } : {}),
    }
    const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
    if (selected.length > 0 && totalBytes + bytes > MAX_CATALOG_BYTES) break
    totalBytes += bytes
    selected.push(entry)
  }

  return { tools: selected, ptcRootDetected: false }
}

function formatContentBlocks(blocks, additionalContexts) {
  const parts = []
  let remaining = MAX_RESULT_CHARS
  const pushText = text => {
    if (!text || remaining <= 0) return
    if (text.length > remaining) {
      parts.push(`${text.slice(0, Math.max(0, remaining - 16))}\n...[truncated]`)
      remaining = 0
      return
    }
    parts.push(text)
    remaining -= text.length
  }
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      pushText(block.text)
    } else if (block?.type === 'image' && block.attachment) {
      pushText(`[image attachment: ${block.attachment.name || block.attachment.attachmentId}]`)
    } else if (block?.type === 'file' && block.attachment) {
      pushText(`[file attachment: ${block.attachment.name || block.attachment.attachmentId}]`)
    } else if (block) {
      pushText(JSON.stringify(block))
    }
  }
  for (const ctxMsg of additionalContexts ?? []) {
    for (const block of ctxMsg?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        pushText(`\n[dsh-context]\n${block.text}`)
      }
    }
  }
  const text = parts.join('\n') || '(empty tool result)'
  return [{ type: 'text', text }]
}

function buildBridgeInstructions(hasTimelinePlanning = false) {
  const lines = [
    'Curated DSH host tools. DSH approval, guard, and sandbox rules apply to every call on this server.',
  ]
  if (hasTimelinePlanning) {
    lines.push(
      'DSH Timeline is active: use timeline_tree, timeline_tasks, and timeline_pull (with timeline_read and timeline_reply for discussions) to track multi-step work in DSH Timeline instead of relying solely on built-in update_steps.',
    )
  }
  return lines.join('\n')
}

/**
 * Host-owned loopback HTTP MCP bridge exposing curated, non-overlapping DSH tools
 * through DSH's own `ctx.tools.execute()` pipeline (preserving DSH approval & sandbox).
 */
export async function openDshToolBridge({ ctx, agent, onAudit }) {
  const toolsService = ctx.get?.('tools')
  const agentsService = ctx.get?.('agents')
  if (!toolsService || typeof toolsService.getAll !== 'function' || typeof toolsService.execute !== 'function') {
    return undefined
  }

  const readCurrentCatalog = () => {
    try {
      const all = toolsService.getAll(agent)
      return selectBridgedTools(all)
    } catch (error) {
      ctx.logger?.warn?.(`antigravity-acp: failed to inspect DSH tools for bridge: ${String(error)}`)
      return { tools: [], ptcRootDetected: false }
    }
  }

  const initial = readCurrentCatalog()
  if (initial.ptcRootDetected) {
    ctx.logger?.warn?.('antigravity-acp: DSH agent uses a PTC tool root (run_code only); curated DSH tool bridge skipped.')
    return undefined
  }
  if (initial.tools.length === 0) return undefined

  const initialNames = new Set(initial.tools.map(t => t.name))
  const isWorker = isSubagentSession(agent, ctx)
  const hasTimelinePlanning = !isWorker && initialNames.has('timeline_tree') && initialNames.has('timeline_tasks')

  function validateCall(params) {
    const name = params?.name
    if (typeof name !== 'string' || !name) {
      return { isError: true, content: [{ type: 'text', text: 'Tool name is required.' }] }
    }
    const { tools: currentTools } = readCurrentCatalog()
    if (!currentTools.some(item => item.name === name)) {
      return { isError: true, content: [{ type: 'text', text: `Tool "${name}" is not exposed by the curated DSH bridge.` }] }
    }
    return undefined
  }

  function emitAudit(record) {
    if (typeof onAudit !== 'function') return
    const snapshot = bridgeCallSnapshot(record)
    if (!snapshot) return
    try {
      onAudit(snapshot)
    } catch (error) {
      ctx.logger?.warn?.(`antigravity-acp: dsh_tools bridge audit failed: ${String(error)}`)
    }
  }

  async function callTool(params, signal) {
    const name = params.name
    if (agentsService && agentsService.get(agent.id) !== agent) {
      return { isError: true, content: [{ type: 'text', text: 'Target DSH agent is no longer active.' }] }
    }

    const startedAt = Date.now()
    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`DSH tool "${name}" exceeded ${Math.round(SOFT_CALL_TIMEOUT_MS / 1000)}s bridge soft timeout.`))
    }, SOFT_CALL_TIMEOUT_MS)
    timer.unref?.()
    const combinedSignal = AbortSignal.any([signal, timeoutController.signal])
    const argsObj = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const hostCallId = `agy-dsh-${randomUUID()}`

    try {
      const batch = await toolsService.execute({
        calls: [{
          type: 'tool-call',
          id: hostCallId,
          name,
          arguments: JSON.stringify(argsObj),
        }],
        agent,
        signal: combinedSignal,
      })
      const outcome = batch?.results?.[0]
      if (!outcome) {
        const message = `DSH tool "${name}" returned no outcome.`
        const updatedAt = Date.now()
        emitAudit({
          server: MCP_NAME,
          callId: hostCallId,
          toolName: name,
          status: 'failed',
          startedAt,
          updatedAt,
          durationMs: updatedAt - startedAt,
          args: argsObj,
          isError: true,
          error: message,
        })
        return { isError: true, content: [{ type: 'text', text: message }] }
      }
      const isError = outcome.isError === true
      const content = formatContentBlocks(outcome.content, batch.additionalContexts)
      const updatedAt = Date.now()
      const resultText = content[0]?.text ?? ''
      emitAudit({
        server: MCP_NAME,
        callId: hostCallId,
        toolName: name,
        status: isError ? 'failed' : 'completed',
        startedAt,
        updatedAt,
        durationMs: updatedAt - startedAt,
        args: argsObj,
        resultText,
        isError,
        ...(isError ? { error: resultText } : {}),
      })
      return isError ? { isError: true, content } : { content }
    } catch (error) {
      const message = timeoutController.signal.aborted
        ? String(timeoutController.signal.reason?.message ?? `DSH tool "${name}" timed out.`)
        : combinedSignal.aborted
          ? `DSH tool "${name}" was cancelled.`
          : error instanceof Error && error.message
            ? error.message
            : `DSH tool "${name}" failed.`
      const updatedAt = Date.now()
      emitAudit({
        server: MCP_NAME,
        callId: hostCallId,
        toolName: name,
        status: 'failed',
        startedAt,
        updatedAt,
        durationMs: updatedAt - startedAt,
        args: argsObj,
        isError: true,
        error: message,
      })
      return { isError: true, content: [{ type: 'text', text: message }] }
    } finally {
      clearTimeout(timer)
    }
  }

  const mcp = await openLoopbackMcpServer({
    name: MCP_NAME,
    instructions: buildBridgeInstructions(hasTimelinePlanning),
    maxConcurrentCalls: MAX_CONCURRENT_CALLS,
    listTools: () => readCurrentCatalog().tools,
    validateCall,
    callTool,
    promptRequiredError: () => ({ isError: true, content: [{ type: 'text', text: 'A live Antigravity prompt is required to call DSH tools.' }] }),
    concurrencyError: () => ({ isError: true, content: [{ type: 'text', text: 'Too many concurrent DSH bridge tool calls.' }] }),
  })

  return {
    mcpServer: mcp.mcpServer,
    ...(hasTimelinePlanning ? { systemPromptAppend: DSH_TIMELINE_SYSTEM_PROMPT_APPEND } : {}),
    hasTool: name => initialNames.has(name),
    toolNames: () => [...initialNames],
    get activeCallCount() { return mcp.activeCallCount },
    beginPrompt: mcp.beginPrompt,
    close: mcp.close,
  }
}
