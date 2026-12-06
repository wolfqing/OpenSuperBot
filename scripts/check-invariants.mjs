import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean)

const errors = []

// 1. Custody-first dependency check: forbid third-party telemetry/analytics SDKs.
const BANNED_TELEMETRY_PKGS = [
  'posthog',
  'mixpanel',
  '@sentry/',
  'amplitude',
  '@segment/',
  'datadog',
  'applicationinsights',
  'umami',
  'plausible',
]

for (const pkgRel of ['package.json', 'gateway/package.json', 'web/package.json', 'desktop/package.json']) {
  const pkgPath = join(REPO, pkgRel)
  if (!existsSync(pkgPath)) continue
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  }
  for (const dep of Object.keys(allDeps)) {
    if (BANNED_TELEMETRY_PKGS.some((b) => dep.includes(b))) {
      errors.push(`Telemetry/analytics package forbidden by custody boundary: ${dep} in ${pkgRel}`)
    }
  }
}

// 2. Personal path leak check (disallow /Users/<realname>/ or /home/<realname>/ in non-test tracked files).
const ALLOWED_PLACEHOLDER_USERS = new Set(['YOU', 'alice', 'bob', 'op', 'user', 'username', 'yourname', 'me', 'runner', 'node', 'bot'])
const PERSONAL_PATH_RE = /\/(?:Users|home)\/([A-Za-z0-9._-]+)\//g

for (const rel of tracked) {
  if (rel.includes('/test/') || rel.endsWith('.test.ts') || rel.endsWith('.test.tsx') || rel.endsWith('.png') || rel.endsWith('.jpg') || rel.endsWith('.ico') || rel.endsWith('.icns')) {
    continue
  }
  const abs = join(REPO, rel)
  if (!existsSync(abs)) continue
  const content = readFileSync(abs, 'utf8')
  for (const m of content.matchAll(PERSONAL_PATH_RE)) {
    const user = m[1]
    if (!ALLOWED_PLACEHOLDER_USERS.has(user)) {
      errors.push(`Personal home path leak "/${user}/" in tracked file: ${rel}`)
    }
  }
}

// 3. Broken relative markdown link check (ignoring fenced code blocks and inline code spans).
function stripCode(md) {
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '')
}

for (const rel of tracked) {
  if (!rel.endsWith('.md')) continue
  const abs = join(REPO, rel)
  if (!existsSync(abs)) continue
  const text = stripCode(readFileSync(abs, 'utf8'))
  for (const m of text.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
    const target = m[1]
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue
    const resolved = normalize(join(dirname(abs), target))
    if (!existsSync(resolved)) {
      errors.push(`Broken relative markdown link in ${rel}: "${target}"`)
    }
  }
}

// 4. Desktop staging completeness: every gateway/skills/*.md must be checked in desktop/scripts/stage.mjs.
const stageScript = readFileSync(join(REPO, 'desktop/scripts/stage.mjs'), 'utf8')
const skillFiles = readdirSync(join(REPO, 'gateway/skills')).filter((f) => f.endsWith('.md')).sort()
for (const skill of skillFiles) {
  if (!stageScript.includes(`gateway/skills/${skill}`)) {
    errors.push(`desktop/scripts/stage.mjs is missing staging assertion for gateway/skills/${skill}`)
  }
}
if (!stageScript.includes("'teammates'") && !stageScript.includes('"teammates"')) {
  errors.push('desktop/scripts/stage.mjs must stage teammates directory')
}

// 5. Root instruction bloat guard: keep AGENTS.md and CONTRIBUTING.md concise (<= 1,500 bytes).
for (const [doc, maxBytes] of [['AGENTS.md', 1500], ['CONTRIBUTING.md', 1500]]) {
  const docPath = join(REPO, doc)
  if (existsSync(docPath)) {
    const size = Buffer.byteLength(readFileSync(docPath, 'utf8'), 'utf8')
    if (size > maxBytes) {
      errors.push(`${doc} exceeds ${maxBytes} bytes (${size} bytes); enforce rules in tests/lints instead of prose`)
    }
  }
}

if (errors.length > 0) {
  console.error('[check-invariants] FAILED:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

console.log(`[check-invariants] OK (${tracked.length} tracked files checked)`)
