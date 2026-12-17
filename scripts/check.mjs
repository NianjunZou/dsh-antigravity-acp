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

if (pkg.name !== '@pianner/dsh-antigravity-acp') fail(`Unexpected package.json name: ${pkg.name}`)
if (!pkg.engines?.dsh) fail('package.json missing engines.dsh')
const escapedName = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
if (!new RegExp(`^\\s*name:\\s*(['"])${escapedName}\\1\\s*$`, 'm').test(patch)) {
  fail(`cordis.patch.yml must declare a quoted "name: '${pkg.name}'"`)
}
if (!clientSource.includes(`id: '${pkg.name}'`)) fail(`src/client/index.js module loader id must match "${pkg.name}"`)

if (/require\s*\(\s*['"]@deepseek-ai\/dsh-client-/.test(clientSource)) {
  fail('src/client/index.js must not require() internal @deepseek-ai/dsh-client-* packages')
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

function collectJs(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJs(full))
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full)
  }
  return out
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
