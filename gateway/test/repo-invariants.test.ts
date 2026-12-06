import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHANNEL_READ_TOOL_NAMES, CHANNEL_WRITE_TOOL_NAMES } from '../src/channels/tools.js'
import { isHandleAllowlisted, normalizeAllowlist, normalizeHandle } from '../src/channels/store.js'
import { loadConfig } from '../src/config.js'
import { CONNECTOR_READ_TOOL_NAMES, CONNECTOR_WRITE_TOOL_NAMES } from '../src/connectors/tools.js'
import { parseSoul } from '../src/soul.js'
import { BUILTIN_SKILLS } from '../src/builtin-skills.js'
import {
  OPERATOR_ONLY_TOOL_NAMES,
  PREPARE_TOOL_NAMES,
  WATCH_TOOL_NAMES,
  buildTools,
} from '../src/tools.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const KNOWN_TOOL_PREFIXES = [
  'browser_',
  'wiki_',
  'space_',
  'channel_',
  'mail_',
  'calendar_',
  'notion_',
  'slack_',
  'polery_',
  'manage_',
  'update_goal_',
  'hold_for_',
  'ask_',
  'save_',
  'forget_',
  'propose_',
  'create_',
  'stop_',
  'delegate_',
  'steer_',
  'cancel_',
  'list_background_',
  'message_',
  'read_',
  'write_',
  'publish_',
  'web_',
  'search_history',
]

function isToolLikeToken(token: string): boolean {
  if (!/^[a-z][a-z0-9_]+$/.test(token)) return false
  if (token.endsWith('_')) return false
  return KNOWN_TOOL_PREFIXES.some((prefix) =>
    prefix.endsWith('_') ? token.startsWith(prefix) : token === prefix,
  )
}

function canonicalToolNames(): Set<string> {
  const fullTools = buildTools({
    hasComputer: true,
    canRelay: true,
    hasSkills: true,
    hasWiki: true,
    canProposeRule: true,
    canBackgroundTasks: true,
    canDispatchPlan: true,
    operatorTurn: true,
    shell: true,
    kind: 'docker',
    hasVaultItems: true,
    hasFeed: true,
    hasGoals: true,
    hasActiveGoals: true,
    hasSpaces: true,
    hasReadableSpaces: true,
    hasEditableSpaces: true,
    hasWebResearch: true,
  })
  const names = new Set<string>(fullTools.map((t) => t.function.name))
  for (const name of CONNECTOR_READ_TOOL_NAMES) names.add(name)
  for (const name of CONNECTOR_WRITE_TOOL_NAMES) names.add(name)
  for (const name of CHANNEL_READ_TOOL_NAMES) names.add(name)
  for (const name of CHANNEL_WRITE_TOOL_NAMES) names.add(name)
  return names
}

function extractBacktickedTools(markdown: string): string[] {
  const found = new Set<string>()
  for (const match of markdown.matchAll(/`([a-z][a-z0-9_]+)(?:\([^)]*\))?`/g)) {
    const token = match[1]!
    if (isToolLikeToken(token)) found.add(token)
  }
  return [...found]
}

describe('repository security & runtime asset invariants', () => {
  it('validates every backticked tool reference in teammates/*, gateway/skills/*, and builtin-skills against the tool registry', () => {
    const validTools = canonicalToolNames()
    const files: { label: string; content: string }[] = []

    const teammatesDir = join(REPO_ROOT, 'teammates')
    for (const entry of readdirSync(teammatesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const agentsPath = join(teammatesDir, entry.name, 'AGENTS.md')
      files.push({ label: `teammates/${entry.name}/AGENTS.md`, content: readFileSync(agentsPath, 'utf8') })
    }

    const skillsDir = join(REPO_ROOT, 'gateway', 'skills')
    for (const file of readdirSync(skillsDir).filter((f) => f.endsWith('.md'))) {
      files.push({ label: `gateway/skills/${file}`, content: readFileSync(join(skillsDir, file), 'utf8') })
    }

    for (const skill of BUILTIN_SKILLS) {
      files.push({ label: `builtin-skill:${skill.name}`, content: skill.body })
    }

    const unknown: string[] = []
    for (const file of files) {
      for (const tool of extractBacktickedTools(file.content)) {
        if (!validTools.has(tool)) unknown.push(`${file.label}: unknown tool \`${tool}\``)
      }
    }

    expect(unknown).toEqual([])
  })

  it('enforces WATCH_TOOL_NAMES, PREPARE_TOOL_NAMES, and OPERATOR_ONLY_TOOL_NAMES security boundaries', () => {
    const forbiddenInWatch = [
      'shell',
      'write_file',
      'browser_click',
      'browser_type',
      'browser_press',
      'browser_fill_secret',
      'channel_send_message',
      'wiki_upsert',
      'wiki_patch',
      'save_memory',
      'forget_memory',
      'create_routine',
      'stop_routine',
      'message_bot',
      'manage_goal',
      'manage_space',
      'space_upsert_item',
      'space_delete_item',
      'create_dispatch_plan',
      ...CONNECTOR_WRITE_TOOL_NAMES,
    ]
    for (const name of forbiddenInWatch) {
      expect(WATCH_TOOL_NAMES.has(name), `WATCH_TOOL_NAMES must not include ${name}`).toBe(false)
    }

    for (const name of WATCH_TOOL_NAMES) {
      expect(PREPARE_TOOL_NAMES.has(name), `PREPARE_TOOL_NAMES must include watch tool ${name}`).toBe(true)
    }
    expect(PREPARE_TOOL_NAMES.has('wiki_upsert')).toBe(true)
    expect(PREPARE_TOOL_NAMES.has('wiki_patch')).toBe(true)
    expect(PREPARE_TOOL_NAMES.has('write_file')).toBe(true)
    expect(PREPARE_TOOL_NAMES.has('shell')).toBe(false)
    expect(PREPARE_TOOL_NAMES.has('channel_send_message')).toBe(false)
    expect(PREPARE_TOOL_NAMES.has('message_bot')).toBe(false)

    for (const opTool of ['save_memory', 'forget_memory', 'create_routine', 'stop_routine', 'manage_goal', 'manage_space']) {
      expect(OPERATOR_ONLY_TOOL_NAMES.has(opTool), `OPERATOR_ONLY_TOOL_NAMES must include ${opTool}`).toBe(true)
    }

    for (const chRead of CHANNEL_READ_TOOL_NAMES) {
      expect(WATCH_TOOL_NAMES.has(chRead), `WATCH_TOOL_NAMES must include channel read tool ${chRead}`).toBe(true)
    }
    for (const chWrite of CHANNEL_WRITE_TOOL_NAMES) {
      expect(WATCH_TOOL_NAMES.has(chWrite)).toBe(false)
      expect(PREPARE_TOOL_NAMES.has(chWrite)).toBe(false)
    }
  })

  it('requires every shipped teammate folder to have SOUL.md (role + emoji frontmatter) and AGENTS.md', () => {
    const teammatesDir = join(REPO_ROOT, 'teammates')
    const dirs = readdirSync(teammatesDir, { withFileTypes: true }).filter((e) => e.isDirectory())
    expect(dirs.length).toBeGreaterThanOrEqual(4)

    for (const dir of dirs) {
      const soulPath = join(teammatesDir, dir.name, 'SOUL.md')
      const agentsPath = join(teammatesDir, dir.name, 'AGENTS.md')
      expect(existsSync(soulPath), `missing ${soulPath}`).toBe(true)
      expect(existsSync(agentsPath), `missing ${agentsPath}`).toBe(true)

      const { meta } = parseSoul(readFileSync(soulPath, 'utf8'))
      expect(meta.role?.trim().length).toBeGreaterThan(0)
      expect(meta.emoji?.trim().length).toBeGreaterThan(0)
    }
  })

  it('binds gateway host to 127.0.0.1 by default (custody boundary)', () => {
    const cfg = loadConfig({})
    expect(cfg.host).toBe('127.0.0.1')
  })

  it('normalizes and deduplicates equivalent phone and case-variant email channel handles', () => {
    expect(normalizeHandle('+1 (415) 555-0101')).toBe('+14155550101')
    expect(normalizeHandle('  Alice@Example.COM  ')).toBe('alice@example.com')
    expect(normalizeAllowlist(['+1 (415) 555-0101', '+14155550101', 'Alice@Example.com', 'alice@example.com'])).toEqual([
      '+14155550101',
      'Alice@Example.com',
    ])
    expect(isHandleAllowlisted('+14155550101', ['+1 (415) 555-0101'])).toBe(true)
    expect(isHandleAllowlisted('alice@example.com', ['Alice@Example.com'])).toBe(true)
  })
})
