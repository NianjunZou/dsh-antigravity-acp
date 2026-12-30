#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []

function fail(message) { errors.push(message) }

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const clientSource = readFileSync(join(root, 'src/client/index.js'), 'utf8')
const toolActivitySource = readFileSync(join(root, 'src/host/tool-activity.js'), 'utf8')

if (pkg.name !== '@pianner/dsh-antigravity-acp') fail(`Unexpected package.json name: ${pkg.name}`)
if (!pkg.engines?.dsh) fail('package.json missing engines.dsh')
if (!toolActivitySource.includes("export const TOOL_ACTIVITY_EVENT = 'plugin:antigravity-acp/tool-activity'")) {
  fail('tool activity must use the rc.4 plugin: record namespace')
}
if (toolActivitySource.includes('surfaceOp')) {
  fail('tool activity must stay a log-only (non-surface) record')
}
const escapedName = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
if (!new RegExp(`^\\s*name:\\s*(['"])${escapedName}\\1\\s*$`, 'm').test(patch)) {
  fail(`cordis.patch.yml must declare a quoted "name: '${pkg.name}'"`)
}
if (!clientSource.includes(`id: '${pkg.name}'`)) fail(`src/client/index.js module loader id must match "${pkg.name}"`)

const ALLOWED_CLIENT_REQUIRES = new Set([
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-store',
])
for (const match of clientSource.matchAll(/require\s*\(\s*['"](@deepseek-ai\/dsh-client-[^'"]+)['"]\s*\)/g)) {
  if (!ALLOWED_CLIENT_REQUIRES.has(match[1])) {
    fail(`src/client/index.js must not require() internal @deepseek-ai/dsh-client-* package: ${match[1]}`)
  }
}

// Only our own read-only chat node keys are allowed. Native node keys stay untouched.
const ownChatNodeKinds = [
  ['TOOL_ACTIVITY_KIND', 'antigravity-tool-activity'],
  ['PLAN_KIND', 'antigravity-plan'],
  ['COMMANDS_KIND', 'antigravity-commands'],
  ['MODEL_SWITCH_KIND', 'antigravity-model-switch'],
]
for (const [constant, kind] of ownChatNodeKinds) {
  if (!clientSource.includes(`const ${constant} = '${kind}'`)) {
    fail(`src/client/index.js must declare its own ${constant}`)
  }
}
if ((clientSource.match(/name:\s*'conversation\.chat\.node'/g) ?? []).length !== ownChatNodeKinds.length) {
  fail(`src/client/index.js must register exactly ${ownChatNodeKinds.length} conversation.chat.node renderers (our own keys only)`)
}
for (const nativeKey of ['tool-call', 'usage', 'assistant-step', 'turn-error', 'user']) {
  if (new RegExp(`\\bkey:\\s*['"]${nativeKey}['"]`).test(clientSource)) {
    fail(`src/client/index.js must not shadow native conversation.chat.node key: ${nativeKey}`)
  }
}
if (clientSource.includes('conversation.input.model.label')) {
  fail('src/client/index.js must not register or shadow conversation.input.model.label')
}
if (/\bid\s*:\s*['"]usage['"]/.test(clientSource)) {
  fail('src/client/index.js must not shadow native id: "usage"')
}
if (clientSource.includes('autoApproveTools')) {
  fail('src/client/index.js must not contain autoApproveTools')
}

const hostConfigSource = readFileSync(join(root, 'src/host/config.js'), 'utf8')
if (hostConfigSource.includes('autoApproveTools')) {
  fail('src/host/config.js must not contain autoApproveTools')
}

const acpProcessSource = readFileSync(join(root, 'src/host/acp-process.js'), 'utf8')
if (acpProcessSource.includes('--dangerously-skip-permissions')
  && !acpProcessSource.includes("if (config.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions')")) {
  fail('src/host/acp-process.js may pass --dangerously-skip-permissions only when config.dangerouslySkipPermissions is true (default true, explicitly disableable)')
}

for (const lang of ['en', 'zh']) {
  const localePath = join(root, 'locale', `${lang}.json`)
  const locale = JSON.parse(readFileSync(localePath, 'utf8'))
  if (!locale?.meta?.title || !locale?.meta?.description || !locale?.meta?.detail) {
    fail(`locale/${lang}.json missing meta.title/description/detail`)
  } else {
    const detailPath = join(root, locale.meta.detail)
    try {
      const info = statSync(detailPath)
      if (!info.isFile() || info.size === 0 || info.size > 1024 * 1024) {
        fail(`Invalid detail file size for locale/${lang}.json: ${locale.meta.detail}`)
      }
    } catch {
      fail(`Missing detail file referenced by locale/${lang}.json: ${locale.meta.detail}`)
    }
  }
}

const iconStat = statSync(join(root, 'icon.svg'))
if (!iconStat.isFile() || iconStat.size === 0 || iconStat.size > 256 * 1024) {
  fail('icon.svg missing or exceeds 256 KiB')
}

const readme = readFileSync(join(root, 'README.md'), 'utf8')
if (!readme.includes('PLUGIN-CONTRACT.md') || !readme.includes('CONTRIBUTING.md')) {
  fail('README.md must link PLUGIN-CONTRACT.md and CONTRIBUTING.md')
}

const REQUIRED_DOCS = [
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'PLUGIN-CONTRACT.md',
  'README.md',
  'SECURITY.md',
  'docs/README.md',
  'docs/DESIGN.md',
  'docs/CONTRACTS.md',
  'docs/STANDARDS.md',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'docs/design/01-protocol-and-lifecycle.md',
  'docs/design/02-session-cursor-and-recovery.md',
  'docs/design/03-catalog-and-model-routing.md',
  'docs/design/04-permissions-and-mcp-bridges.md',
  'docs/design/05-observability-and-client-ui.md',
  'docs/design/06-composer-ux-and-config-simplification.md',
]
for (const rel of REQUIRED_DOCS) {
  try {
    const info = statSync(join(root, rel))
    if (!info.isFile() || info.size === 0) fail(`Required design document is empty: ${rel}`)
  } catch {
    fail(`Missing required design document: ${rel}`)
  }
}

try {
  statSync(join(root, 'docs/archive'))
  fail('docs/archive must not exist; keep docs/ authoritative and free of draft clutter')
} catch {
  // Expected: no docs/archive clutter.
}

const MACHINE_HOME_RE = /(?:\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/
const PRIVATE_IP_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/
const SECRET_TOKEN_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/

function collectFilesByExt(dir, exts) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFilesByExt(full, exts))
    else if (exts.some(ext => entry.name.endsWith(ext))) out.push(full)
  }
  return out
}

const markdownFiles = [
  join(root, 'README.md'),
  join(root, 'AGENTS.md'),
  join(root, 'CONTRIBUTING.md'),
  join(root, 'PLUGIN-CONTRACT.md'),
  join(root, 'CHANGELOG.md'),
  join(root, 'SECURITY.md'),
  ...collectFilesByExt(join(root, 'docs'), ['.md']),
]

for (const file of [
  ...collectFilesByExt(join(root, 'src'), ['.js', '.mjs']),
  ...markdownFiles,
  join(root, 'package.json'),
  join(root, 'cordis.patch.yml'),
  join(root, 'scripts/check.mjs'),
]) {
  const text = readFileSync(file, 'utf8')
  if (MACHINE_HOME_RE.test(text)) {
    fail(`${file} contains a machine-specific absolute home path`)
  }
  if (file !== join(root, 'scripts/check.mjs') && (PRIVATE_IP_RE.test(text) || SECRET_TOKEN_RE.test(text))) {
    fail(`${file} contains a private IP address or secret token pattern`)
  }
}

const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g
for (const mdFile of markdownFiles) {
  const text = readFileSync(mdFile, 'utf8').replace(/```[\s\S]*?```/g, '')
  for (const match of text.matchAll(MD_LINK_RE)) {
    const rawTarget = match[1].trim()
    if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue
    const cleanPath = rawTarget.split('#')[0].trim()
    if (!cleanPath) continue
    const resolvedTarget = resolve(dirname(mdFile), cleanPath)
    try {
      statSync(resolvedTarget)
    } catch {
      fail(`Broken relative link in ${mdFile}: ${rawTarget}`)
    }
  }
}

function collectJs(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJs(full))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full)
  }
  return out
}

for (const file of collectJs(join(root, 'src'))) {
  const source = readFileSync(file, 'utf8')
  if (source.includes('appendPluginRecord') && file !== join(root, 'src/host/adapter.js')) {
    fail(`${file} must not reference appendPluginRecord; only src/host/adapter.js writes plugin: records`)
  }
  if (source.includes('effectivePolicy')) {
    fail(`${file} must not reference private API effectivePolicy`)
  }
}

for (const file of [...collectJs(join(root, 'src')), join(root, 'scripts/check.mjs')]) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (error) {
    fail(`Syntax error in ${file}: ${error.stderr?.toString() || error.message}`)
  }
}

if (errors.length > 0) {
  console.error('CHECK FAILED:')
  for (const err of errors) console.error(` - ${err}`)
  process.exit(1)
}
console.log('CHECK PASSED: manifest, cordis patch, locale/detail, icon, client boundaries, and JS syntax verified.')
