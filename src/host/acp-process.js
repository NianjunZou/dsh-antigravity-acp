import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk'
import manifest from '../../package.json' with { type: 'json' }
import { DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_STOP_GRACE_MS, resolveBinaryPath } from './config.js'
import { AntigravityError } from './errors.js'

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']

/**
 * Build the `agy acp` argument list for one configuration generation.
 */
export function acpArguments(config) {
  const args = ['acp']
  if (config.sandbox) args.push('--sandbox')
  if (config.autoApproveTools) args.push('--dangerously-skip-permissions')
  return args
}

/**
 * Build subprocess environment overrides when `stripHostProxyEnv` is enabled
 * (e.g. Clash TUN environments where leftover Electron proxy vars break API routing).
 */
export function buildSubprocessEnv(config, baseEnv = process.env) {
  if (!config?.stripHostProxyEnv) return undefined
  const env = { ...baseEnv }
  for (const key of PROXY_ENV_KEYS) delete env[key]
  return env
}

/** One agy acp subprocess and its single ACP connection. */
export class AcpProcess {
  #child
  #connection
  #config
  #disposal
  #onExit
  initializeResult

  constructor(child, connection, config, onExit) {
    this.#child = child
    this.#connection = connection
    this.#config = config
    this.#onExit = onExit
    void child.done.then(
      () => {
        connection.close()
        this.#onExit()
      },
      () => {
        connection.close()
        this.#onExit()
      },
    )
  }

  static async start({ runtime, config, cwd, onUpdate, onPermission, onExit }) {
    const executable = await runtime.resolveExecutable(resolveBinaryPath())
    const args = acpArguments(config)
    const env = buildSubprocessEnv(config)
    const child = runtime.spawn({
      argv: [executable, ...args],
      cwd,
      ...(env ? { env } : {}),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: DEFAULT_STOP_GRACE_MS,
    })
    if (!child.stdin || !child.stdout) {
      child.terminate()
      await child.waitForExit()
      throw new AntigravityError('ACP_STDIO_UNAVAILABLE', 'Antigravity did not expose ACP standard streams.')
    }
    child.stderr?.resume()
    let connection
    try {
      const app = client({ name: manifest.name })
        .onNotification(methods.client.session.update, ({ params }) => {
          onUpdate(params)
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => onPermission(params))
      connection = app.connect(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout),
        ),
      )
      const proc = new AcpProcess(child, connection, config, onExit)
      proc.initializeResult = await proc.#request(
        methods.agent.initialize,
        {
          protocolVersion: 1,
          clientInfo: { name: manifest.name, version: manifest.version },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        DEFAULT_REQUEST_TIMEOUT_MS,
      )
      return proc
    } catch (error) {
      connection?.close()
      child.stdin.end()
      try {
        await child.waitForExit(AbortSignal.timeout(DEFAULT_STOP_GRACE_MS))
      } catch {
        child.terminate()
        await child.waitForExit()
      } finally {
        child.stderr?.removeAllListeners()
      }
      throw error
    }
  }

  async #request(method, params, timeoutMs, signal) {
    let timer
    let onAbort
    const interruption = new Promise((_, reject) => {
      if (timeoutMs) {
        timer = setTimeout(() => reject(new AntigravityError('ACP_TIMEOUT', 'The Antigravity operation timed out.')), timeoutMs)
      }
      if (signal) {
        onAbort = () => reject(new AntigravityError('ACP_CANCELLED', 'The Antigravity operation was cancelled.'))
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    })
    try {
      return await Promise.race([this.#connection.agent.request(method, params), interruption])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
  }

  newSession(cwd, mcpServers = []) {
    return this.#request(methods.agent.session.new, { cwd, mcpServers }, DEFAULT_REQUEST_TIMEOUT_MS)
  }

  resumeSession(sessionId, cwd, mcpServers = []) {
    return this.#request(
      methods.agent.session.resume,
      { sessionId, cwd, mcpServers },
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
  }

  loadSession(sessionId, cwd, mcpServers = []) {
    return this.#request(
      methods.agent.session.load,
      { sessionId, cwd, mcpServers },
      DEFAULT_REQUEST_TIMEOUT_MS,
    )
  }

  setConfigOption(sessionId, configId, value) {
    return this.#request(
      methods.agent.session.setConfigOption,
      { sessionId, configId, value },
      DEFAULT_REQUEST_TIMEOUT_MS,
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
      this.#connection.close()
      this.#child.stdin?.end()
      let exited = false
      try {
        exited = await this.#child.waitForExit(AbortSignal.timeout(DEFAULT_STOP_GRACE_MS))
      } finally {
        if (!exited) {
          this.#child.terminate()
          await this.#child.waitForExit()
        }
      }
    })()
    return this.#disposal
  }
}
