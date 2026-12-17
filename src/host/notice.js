import { z } from 'zod'
import { pathToFileURL } from 'node:url'
import { appendPluginRecord as localAppendPluginRecord } from '@deepseek-ai/dsh-session-store'

export const ANTIGRAVITY_NOTICE_RECORD_TYPE = 'plugin:antigravity-acp/notice'
export const ANTIGRAVITY_NOTICE_PROJECTION_KEY = 'antigravityAcpNotice'

const noticeSchema = z.object({
  seq: z.number().int().nonnegative(),
  text: z.string().min(1),
}).strict()

const noticeViewSchema = noticeSchema.nullable()

/**
 * Session projection carrying the last model-family-restore notice.
 * Session projections are pure event folds (no Host write API); the value is
 * folded from the ignorable plugin record appended by {@link announceNotice}.
 */
export const antigravityNoticeProjectionDefinition = {
  key: ANTIGRAVITY_NOTICE_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: noticeViewSchema,
  init: () => null,
  apply: (state, event) => {
    if (!event || event.type !== ANTIGRAVITY_NOTICE_RECORD_TYPE || event.ignorable !== true) return state
    try {
      const parsed = noticeSchema.safeParse({ seq: event.seq, text: event.data?.text })
      return parsed.success ? parsed.data : state
    } catch {
      return state
    }
  },
  wire: {
    viewSchema: noticeViewSchema,
    view: state => state,
    summary: false,
  },
}

function hostAppendCandidates() {
  const urls = new Set()
  const add = path => { if (path) urls.add(pathToFileURL(path).href) }
  try {
    if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
      add(`${process.resourcesPath}/app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/lib/index.js`)
    }
  } catch {
    // Not Electron: no resourcesPath.
  }
  for (const arg of process.argv ?? []) {
    if (typeof arg !== 'string') continue
    const index = arg.indexOf('app.asar')
    if (index < 0) continue
    add(`${arg.slice(0, index)}app.asar/dsh/node_modules/@deepseek-ai/dsh-session-store/lib/index.js`)
  }
  return [...urls]
}

let hostAppendPromise
function loadHostAppendPluginRecord() {
  if (hostAppendPromise !== undefined) return hostAppendPromise
  hostAppendPromise = (async () => {
    // appendPluginRecord closes over the module instance that owns the Session
    // class private field, so a bundle's own copy of dsh-session-store cannot
    // append to the host's Session instances. Prefer the host installation's
    // module instance; fall back to the local copy in tests.
    for (const url of hostAppendCandidates()) {
      try {
        const mod = await import(url)
        if (typeof mod.appendPluginRecord === 'function') return mod.appendPluginRecord
      } catch {
        // Try the next candidate.
      }
    }
    return localAppendPluginRecord
  })()
  return hostAppendPromise
}

/**
 * Append one ignorable plugin record announcing a notice. Best-effort:
 * a failed carrier write must never break the model restore itself.
 */
export async function announceNotice(session, text, logger) {
  if (!session || typeof text !== 'string' || text.length === 0) return undefined
  try {
    const appendPluginRecord = await loadHostAppendPluginRecord()
    return appendPluginRecord(session, ANTIGRAVITY_NOTICE_RECORD_TYPE, { text })
  } catch (error) {
    logger?.warn?.(`antigravity-acp: failed to write the notice carrier record: ${String(error)}`)
    return undefined
  }
}
