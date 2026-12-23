#!/usr/bin/env node
/**
 * Opt-in live E2E smoke test against the locally installed `agy acp` binary.
 *
 * Never runs in `npm test` or `npm run check` because it invokes the real CLI,
 * uses network/quota, and requires an existing `agy` login.
 *
 * Usage:
 *   AGY_LIVE_E2E=1 node scripts/e2e-live.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCatalogFromSession } from '../src/host/catalog.js'
import { resolveConfig } from '../src/host/config.js'
import { NativeAcpSession } from '../src/host/native-session.js'

if (process.env.AGY_LIVE_E2E !== '1') {
  console.log('Skipped live E2E (set AGY_LIVE_E2E=1 to run against the local agy CLI).')
  process.exit(0)
}

function createNodeRuntime() {
  return {
    async resolveExecutable(bin) { return bin },
    spawn({ argv, cwd, env, graceMs = 2000 }) {
      const [cmd, ...args] = argv
      const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
      let exited = false
      const done = new Promise(resolve => {
        child.once('exit', (exitCode, signal) => { exited = true; resolve({ exitCode, signal }) })
        child.once('error', () => { exited = true; resolve({ exitCode: 1, signal: null }) })
      })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          if (exited) return
          child.kill('SIGTERM')
          const timer = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, graceMs)
          timer.unref?.()
        },
        waitForExit(signal) {
          if (exited) return Promise.resolve(true)
          return new Promise(resolve => {
            void done.then(() => resolve(true), () => resolve(true))
            signal?.addEventListener('abort', () => resolve(false), { once: true })
          })
        },
      }
    },
  }
}

async function main() {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-agy-live-e2e-'))
  const runtime = createNodeRuntime()
  const config = resolveConfig({ dangerouslySkipPermissions: false })
  const commandsSeen = []
  let session
  let forked
  try {
    console.log('[1/4] Starting live agy acp session...')
    session = await NativeAcpSession.start({
      runtime,
      config,
      cwd,
      onCommandsSnapshot: snapshot => commandsSeen.push(snapshot),
      signal: AbortSignal.timeout(20_000),
    })
    assert.ok(session.sessionId, 'expected non-empty agy sessionId')

    console.log('[2/4] Verifying per-model catalog & thought_level options...')
    const catalog = buildCatalogFromSession(session)
    assert.ok(catalog.models.length > 0, 'expected at least 1 model from agy')
    console.log(`      Discovered ${catalog.models.length} models; commands snapshots=${commandsSeen.length}`)

    if (session.process.supportsSessionFork) {
      console.log('[3/4] Testing ACP session/fork capability...')
      forked = await NativeAcpSession.start({
        runtime,
        config,
        cwd,
        forkFromSessionId: session.sessionId,
        signal: AbortSignal.timeout(20_000),
      })
      assert.ok(forked.sessionId && forked.sessionId !== session.sessionId, 'fork must yield distinct sessionId')
      console.log(`      Fork succeeded: ${session.sessionId} -> ${forked.sessionId}`)
    } else {
      console.log('[3/4] Skipped session/fork (not advertised by this agy version).')
    }

    if (session.process.supportsSessionList) {
      console.log('[4/4] Testing ACP session/list capability...')
      const listed = await session.process.listSessions({ cwd }, AbortSignal.timeout(10_000))
      assert.ok(Array.isArray(listed?.sessions), 'expected sessions array')
      console.log(`      session/list returned ${listed.sessions.length} entries`)
    } else {
      console.log('[4/4] Skipped session/list (not advertised by this agy version).')
    }

    console.log('LIVE E2E PASSED.')
  } finally {
    await Promise.allSettled([forked?.close?.(), session?.close?.()])
    rmSync(cwd, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error('LIVE E2E FAILED:', error)
  process.exit(1)
})
