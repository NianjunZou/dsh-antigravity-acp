import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import manifest from '../../package.json' with { type: 'json' }
import {
  DEFAULT_FORCE_EXIT_WAIT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_SETUP_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  resolveBinaryPath,
} from './config.js'
import { AntigravityError, formatAcpDiagnosticSuffix } from './errors.js'

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
export const MAX_STDERR_TAIL_BYTES = 8192

function createStderrTailBuffer(maxBytes = MAX_STDERR_TAIL_BYTES) {
  const chunks = []
  let totalBytes = 0
  return {
    push(chunk) {
      if (chunk == null) return
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(String(chunk), 'utf8')
      if (buf.length === 0) return
      if (buf.length >= maxBytes) {
        chunks.length = 0
        chunks.push(buf.subarray(buf.length - maxBytes))
        totalBytes = maxBytes
        return
      }
      chunks.push(buf)
      totalBytes += buf.length
      while (totalBytes > maxBytes && chunks.length > 0) {
        const excess = totalBytes - maxBytes
        const head = chunks[0]
        if (head.length <= excess) {
          chunks.shift()
          totalBytes -= head.length
        } else {
          chunks[0] = head.subarray(excess)
          totalBytes -= excess
        }
      }
    },
    read() {
      if (chunks.length === 0) return ''
      return Buffer.concat(chunks, totalBytes).toString('utf8')
    },
  }
}

function attachStderrTail(error, tail) {
  if (tail && error && typeof error === 'object' && !error.stderrTail) {
    try {
      error.stderrTail = tail
    } catch {
      // Ignore frozen or non-extensible errors.
    }
  }
  return error
}

/**
 * Build the `agy acp` argument list for one configuration generation.
 */
export function acpArguments(config) {
  const args = ['acp']
  if (config.sandbox) args.push('--sandbox')
  if (config.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions')
  return args
}

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1']
const EAGER_MCP_SERVERS_MIN_VERSION = [1, 5, 26]

export function parseAgyVersion(version) {
  if (typeof version !== 'string') return undefined
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function compareVersions(left, right) {
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function ensureLoopbackNoProxy(raw) {
  const tokens = typeof raw === 'string'
    ? raw.split(',').map(token => token.trim()).filter(Boolean)
    : []
  const seen = new Set(tokens.map(token => token.toLowerCase()))
  let changed = false
  for (const host of LOOPBACK_NO_PROXY) {
    if (!seen.has(host)) {
      tokens.push(host)
      seen.add(host)
      changed = true
    }
  }
  return { changed, value: tokens.join(',') }
}

/**
 * Build subprocess environment overrides when `stripHostProxyEnv` is enabled
 * (e.g. Clash TUN environments where leftover Electron proxy vars break API routing),
 * and unconditionally ensure loopback hosts (`localhost`, `127.0.0.1`, `::1`)
 * bypass both env proxies and OS-level proxy discovery so loopback MCP bridge calls stay local.
 */
export function buildSubprocessEnv(config, baseEnv = process.env) {
  const rawUpper = typeof baseEnv?.NO_PROXY === 'string' ? baseEnv.NO_PROXY : undefined
  const rawLower = typeof baseEnv?.no_proxy === 'string' ? baseEnv.no_proxy : undefined
  const mergedUpper = ensureLoopbackNoProxy(rawUpper ?? rawLower ?? '')
  const mergedLower = ensureLoopbackNoProxy(rawLower ?? rawUpper ?? '')
  if (config?.stripHostProxyEnv) {
    const env = { ...baseEnv }
    for (const key of PROXY_ENV_KEYS) delete env[key]
    env.NO_PROXY = mergedUpper.value
    env.no_proxy = mergedLower.value
    return env
  }
  const upperAlreadyOk = rawUpper !== undefined && !mergedUpper.changed
  const lowerAlreadyOk = rawLower !== undefined && !mergedLower.changed
  if (upperAlreadyOk && lowerAlreadyOk) return undefined
  return {
    ...baseEnv,
    NO_PROXY: mergedUpper.value,
    no_proxy: mergedLower.value,
  }
}

/** One agy acp subprocess and its single ACP connection. */
export class AcpProcess {
  #child
  #connection
  #config
  #disposal
  #forcedDisposal
  #fullyDisposed = false
  #exited = false
  #exitInfo = null
  #onExit
  #stderrTailBuffer
  #cleanupStderr
  initializeResult

  constructor(child, connection, config, onExit, { stderrTailBuffer, cleanupStderr } = {}) {
    this.#child = child
    this.#connection = connection
    this.#config = config
    this.#onExit = onExit
    this.#stderrTailBuffer = stderrTailBuffer
    this.#cleanupStderr = cleanupStderr
    void child.done.then(
      info => {
        this.#exitInfo = {
          exitCode: info?.exitCode ?? null,
          signal: info?.signal ?? null,
        }
        this.#notifyExit(this.#exitInfo)
      },
      () => {
        this.#exitInfo = { exitCode: null, signal: null }
        this.#notifyExit(this.#exitInfo)
      },
    )
    void child.done.finally(() => this.#cleanupStderr?.())
    void connection.closed?.then?.(
      () => this.#notifyExit(this.#exitInfo),
      () => this.#notifyExit(this.#exitInfo),
    )
  }

  #notifyExit(exitInfo = this.#exitInfo) {
    if (this.#exited) return
    this.#exited = true
    try {
      this.#connection.close()
    } catch {
      // Ignore errors when closing an already-closed connection.
    }
    this.#onExit?.(exitInfo)
  }

  get exitInfo() {
    return this.#exitInfo
  }

  get stderrTail() {
    return this.#stderrTailBuffer?.read?.() ?? ''
  }

  #sessionCapabilities() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?.sessionCapabilities ?? caps?.session_capabilities
  }

  #withSessionOptions(params, { additionalDirectories, systemPromptAppend, eagerMcpServers } = {}) {
    let out = params
    if (this.supportsAdditionalDirectories && Array.isArray(additionalDirectories) && additionalDirectories.length > 0) {
      out = { ...out, additionalDirectories }
    }
    const antigravityMeta = {}
    if (this.supportsSystemPromptAppend && typeof systemPromptAppend === 'string' && systemPromptAppend.trim().length > 0) {
      antigravityMeta.systemPrompt = { append: systemPromptAppend }
    }
    if (this.supportsEagerMcpServers && Array.isArray(eagerMcpServers) && eagerMcpServers.length > 0) {
      antigravityMeta.eagerMcpServers = [...eagerMcpServers]
    }
    if (Object.keys(antigravityMeta).length > 0) {
      out = {
        ...out,
        _meta: {
          ...(out._meta && typeof out._meta === 'object' ? out._meta : {}),
          antigravity: {
            ...(out._meta?.antigravity && typeof out._meta.antigravity === 'object' ? out._meta.antigravity : {}),
            ...antigravityMeta,
          },
        },
      }
    }
    return out
  }

  get supportsEagerMcpServers() {
    const parsed = parseAgyVersion(this.initializeResult?.agentInfo?.version)
    return Boolean(parsed && compareVersions(parsed, EAGER_MCP_SERVERS_MIN_VERSION) >= 0)
  }

  get supportsLoadSession() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?.loadSession === true || caps?.load_session === true
  }

  get supportsSessionFork() {
    const capabilities = this.#sessionCapabilities()
    return Boolean(capabilities && typeof capabilities === 'object' && Object.hasOwn(capabilities, 'fork'))
  }

  get supportsSessionList() {
    return Boolean(this.#sessionCapabilities()?.list)
  }

  get supportsSessionClose() {
    return Boolean(this.#sessionCapabilities()?.close)
  }

  get supportsAdditionalDirectories() {
    const capabilities = this.#sessionCapabilities()
    return Boolean(capabilities && typeof capabilities === 'object' && capabilities.additionalDirectories != null)
  }

  get supportsSystemPromptAppend() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?._meta?.antigravity?.systemPrompt?.append === true
  }

  get supportsAutoReview() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?._meta?.antigravity?.autoReview === true
  }

  get supportsTier() {
    const caps = this.initializeResult?.agentCapabilities
    return caps?._meta?.antigravity?.tier === true
  }

  static async start({ runtime, config, cwd, onUpdate, onPermission, onElicitation, onExit, signal, envOverrides }) {
    if (signal?.aborted) {
      throw new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.')
    }
    const executable = await runtime.resolveExecutable(resolveBinaryPath())
    if (signal?.aborted) {
      throw new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.')
    }
    const args = acpArguments(config)
    let env = buildSubprocessEnv(config)
    if (envOverrides && typeof envOverrides === 'object') {
      env = { ...(env ?? process.env), ...envOverrides }
    }
    const child = runtime.spawn({
      argv: [executable, ...args],
      cwd,
      ...(env ? { env } : {}),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: DEFAULT_STOP_GRACE_MS,
    })
    const stderrTailBuffer = createStderrTailBuffer()
    const onStderrData = chunk => { stderrTailBuffer.push(chunk) }
    let stderrAttached = false
    const cleanupStderr = () => {
      if (!stderrAttached) return
      stderrAttached = false
      if (typeof child.stderr?.removeListener === 'function') {
        child.stderr.removeListener('data', onStderrData)
      } else {
        child.stderr?.removeAllListeners?.()
      }
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      stderrAttached = true
      child.stderr.on('data', onStderrData)
    } else {
      child.stderr?.resume?.()
    }
    if (!child.stdin || !child.stdout) {
      try {
        child.terminate()
        await child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false)
        const error = new AntigravityError('ACP_STDIO_UNAVAILABLE', 'Antigravity did not expose ACP standard streams.')
        attachStderrTail(error, stderrTailBuffer.read())
        throw error
      } finally {
        cleanupStderr()
      }
    }
    let connection
    let proc
    try {
      const app = client({ name: manifest.name })
        .onNotification(methods.client.session.update, ({ params }) => {
          onUpdate(params)
        })
        .onRequest(methods.client.session.requestPermission, ({ params, signal: rpcSignal }) =>
          onPermission(params, rpcSignal))
      if (typeof onElicitation === 'function') {
        app.onRequest(methods.client.elicitation.create, ({ params, signal: rpcSignal }) =>
          onElicitation(params, rpcSignal))
      }
      connection = app.connect(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout),
        ),
      )
      proc = new AcpProcess(child, connection, config, onExit, { stderrTailBuffer, cleanupStderr })
      proc.initializeResult = await proc.#request(
        methods.agent.initialize,
        {
          protocolVersion: 1,
          clientInfo: { name: manifest.name, version: manifest.version },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            plan: {},
            session: { compaction: {}, notices: {} },
            ...(typeof onElicitation === 'function' ? { elicitation: { form: {} } } : {}),
          },
        },
        DEFAULT_SESSION_SETUP_TIMEOUT_MS,
        signal,
      )
      return proc
    } catch (error) {
      try {
        if (proc) {
          if (signal?.aborted) {
            await proc.forceTerminate()
          } else {
            await proc.dispose()
          }
        } else {
          try { connection?.close() } catch {}
          if (signal?.aborted) {
            child.terminate()
            await child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false)
          } else {
            try { child.stdin.end() } catch {}
            const exited = await child.waitForExit(AbortSignal.timeout(DEFAULT_STOP_GRACE_MS)).catch(() => false)
            if (!exited) {
              child.terminate()
              await child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false)
            }
          }
        }
      } finally {
        cleanupStderr()
      }
      attachStderrTail(error, stderrTailBuffer.read())
      throw error
    }
  }

  async #request(method, params, timeoutMs, signal) {
    if (signal?.aborted) {
      throw attachStderrTail(
        new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.'),
        this.stderrTail,
      )
    }
    let timer
    let onAbort
    const interruption = new Promise((_, reject) => {
      if (timeoutMs) {
        timer = setTimeout(() => {
          const seconds = Math.max(1, Math.round(timeoutMs / 1000))
          const suffix = formatAcpDiagnosticSuffix({
            stderrTail: this.stderrTail,
            exitCode: this.#exitInfo?.exitCode,
            exitSignal: this.#exitInfo?.signal,
          })
          reject(new AntigravityError('ACP_TIMEOUT', `The Antigravity ${method} operation timed out after ${seconds}s.${suffix}`))
        }, timeoutMs)
      }
      if (signal) {
        onAbort = () => reject(new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.'))
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    try {
      return await Promise.race([this.#connection.agent.request(method, params), interruption])
    } catch (error) {
      attachStderrTail(error, this.stderrTail)
      throw error
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
  }

  newSession(cwd, mcpServers = [], signal, additionalDirectories, options) {
    return this.#request(
      methods.agent.session.new,
      this.#withSessionOptions({ cwd, mcpServers }, { additionalDirectories, ...options }),
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      signal,
    )
  }

  resumeSession(sessionId, cwd, mcpServers = [], signal, additionalDirectories, options) {
    return this.#request(
      methods.agent.session.resume,
      this.#withSessionOptions({ sessionId, cwd, mcpServers }, { additionalDirectories, ...options }),
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      signal,
    )
  }

  loadSession(sessionId, cwd, mcpServers = [], signal, additionalDirectories, options) {
    return this.#request(
      methods.agent.session.load,
      this.#withSessionOptions({ sessionId, cwd, mcpServers }, { additionalDirectories, ...options }),
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      signal,
    )
  }

  forkSession(sessionId, cwd, mcpServers = [], signal, additionalDirectories, options) {
    return this.#request(
      'session/fork',
      this.#withSessionOptions({ sessionId, cwd, mcpServers }, { additionalDirectories, ...options }),
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      signal,
    )
  }

  listSessions({ cwd, cursor } = {}, signal) {
    return this.#request('session/list', { cwd: cwd ?? null, cursor: cursor ?? null }, DEFAULT_REQUEST_TIMEOUT_MS, signal)
  }

  closeSession(sessionId, signal) {
    return this.#request('session/close', { sessionId }, DEFAULT_REQUEST_TIMEOUT_MS, signal)
  }

  setConfigOption(sessionId, configId, value, signal) {
    return this.#request(
      methods.agent.session.setConfigOption,
      { sessionId, configId, value },
      DEFAULT_REQUEST_TIMEOUT_MS,
      signal,
    )
  }

  setMode(sessionId, modeId, signal) {
    return this.#request(
      methods.agent.session.setMode,
      { sessionId, modeId },
      DEFAULT_REQUEST_TIMEOUT_MS,
      signal,
    )
  }

  get promptCapabilities() {
    const caps = this.initializeResult?.agentCapabilities?.promptCapabilities
    return {
      image: caps?.image === true,
      audio: caps?.audio === true,
      embeddedContext: caps?.embeddedContext === true,
    }
  }

  prompt(sessionId, input, signal) {
    const prompt = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    return this.#request(
      methods.agent.session.prompt,
      { sessionId, prompt },
      undefined,
      signal,
    )
  }

  async cancel(sessionId) {
    await this.#connection.agent.notify(methods.agent.session.cancel, { sessionId })
  }

  async dispose() {
    this.#disposal ??= (async () => {
      try {
        try { this.#connection.close() } catch {}
        try { this.#child.stdin?.end?.() } catch {}
        const exited = await this.#child.waitForExit(AbortSignal.timeout(DEFAULT_STOP_GRACE_MS)).catch(() => false)
        if (!exited) {
          this.#child.terminate()
          await this.#child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false)
        }
        this.#fullyDisposed = true
      } finally {
        this.#cleanupStderr?.()
      }
    })()
    return this.#disposal
  }

  async forceTerminate() {
    if (this.#fullyDisposed) return this.#disposal
    this.#forcedDisposal ??= (async () => {
      try {
        try { this.#connection.close() } catch {}
        this.#child.terminate()
        await this.#child.waitForExit(AbortSignal.timeout(DEFAULT_FORCE_EXIT_WAIT_MS)).catch(() => false)
        this.#fullyDisposed = true
      } finally {
        this.#cleanupStderr?.()
      }
    })()
    this.#disposal ??= this.#forcedDisposal
    return this.#forcedDisposal
  }
}
