import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import {
  SCHEMA_VERSION, ensureDmThread, ensureGroupThread, insertMessage, listBotsWithLastMessage, listConversations,
  listMessages, openDb, runMigrations, schemaVersion, threadMembers, updateMessagePayload, upsertBot, type Migration,
} from '../src/db.js'

const scout = { id: 'researcher', name: 'Scout', role: 'research', emoji: '🔎', soul_path: '' }

describe('db', () => {
  it('roundtrips messages with JSON payload in order', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    const tid = ensureDmThread(db, 'researcher')
    expect(tid).toBe('dm:researcher')
    insertMessage(db, { threadId: tid, sender: 'user', kind: 'text', content: 'hi' })
    const report = insertMessage(db, {
      threadId: tid, sender: 'researcher', kind: 'report',
      payload: { lines: [{ system: 'Web', result: 'scanned', count: '3 pages' }] },
    })
    expect(report.id).toBeGreaterThan(0)
    const all = listMessages(db, tid)
    expect(all.map((m) => m.kind)).toEqual(['text', 'report'])
    expect((all[1]!.payload as { lines: { system: string }[] }).lines[0]!.system).toBe('Web')
  })

  it('ensureDmThread is idempotent', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    ensureDmThread(db, 'researcher')
    ensureDmThread(db, 'researcher')
    expect(db.prepare('SELECT COUNT(*) c FROM threads').get()).toMatchObject({ c: 1 })
  })

  it('lists bots with last message for sidebar', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    upsertBot(db, { id: 'market-watch', name: 'Ticker', role: 'markets', emoji: '📈', soul_path: '' })
    const tid = ensureDmThread(db, 'researcher')
    ensureDmThread(db, 'market-watch')
    insertMessage(db, { threadId: tid, sender: 'user', kind: 'text', content: 'first' })
    insertMessage(db, { threadId: tid, sender: 'researcher', kind: 'text', content: 'Done.' })
    const rows = listBotsWithLastMessage(db)
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    expect(byId['researcher']!.last_message!.content).toBe('Done.')
    expect(byId['market-watch']!.last_message).toBeNull()
    expect(byId['researcher']!.thread_id).toBe('dm:researcher')
  })

  it('upsertBot updates in place', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    upsertBot(db, { ...scout, name: 'Scout II' })
    expect(db.prepare('SELECT name FROM bots WHERE id = ?').get('researcher')).toMatchObject({ name: 'Scout II' })
  })
})

describe('updateMessagePayload', () => {
  it('rewrites a stored payload in place', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    const tid = ensureDmThread(db, 'researcher')
    const m = insertMessage(db, {
      threadId: tid, sender: 'researcher', kind: 'approval_request',
      payload: { approvalId: 1, action: 'send 4 drafts', status: 'pending' },
    })
    updateMessagePayload(db, m.id, { approvalId: 1, action: 'send 4 drafts', status: 'approved' })
    const stored = listMessages(db, tid)[0]!
    expect((stored.payload as { status: string }).status).toBe('approved')
    expect(stored.kind).toBe('approval_request')
  })
})

describe('schema', () => {
  it('provides approvals and routines tables', () => {
    const db = openDb(':memory:')
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name)
    expect(names).toEqual(expect.arrayContaining(['bots', 'threads', 'messages', 'approvals', 'routines', 'workflows']))
  })
})

describe('group threads', () => {
  it('creates a group with members and is idempotent', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    upsertBot(db, { id: 'market-watch', name: 'Ticker', role: 'markets', emoji: '📈', soul_path: '' })
    const id = ensureGroupThread(db, 'group:offsite-crew', 'Offsite crew', ['researcher', 'market-watch'])
    expect(id).toBe('group:offsite-crew')
    expect(threadMembers(db, id)).toEqual(['researcher', 'market-watch'])
    ensureGroupThread(db, 'group:offsite-crew', 'Offsite crew', ['researcher', 'market-watch'])
    expect(threadMembers(db, id)).toEqual(['researcher', 'market-watch'])
  })

  it('adds newly seeded members to an existing group', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    ensureGroupThread(db, 'group:offsite-crew', 'Offsite crew', ['researcher'])
    upsertBot(db, { id: 'chief', name: 'Chief', role: 'staff', emoji: '🎖️', soul_path: '' })
    ensureGroupThread(db, 'group:offsite-crew', 'Offsite crew', ['researcher', 'chief'])
    expect(threadMembers(db, 'group:offsite-crew')).toEqual(['researcher', 'chief'])
  })
})

describe('listConversations', () => {
  it('lists dms by bot name then groups by title, each with its last message', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    upsertBot(db, { id: 'market-watch', name: 'Ticker', role: 'markets', emoji: '📈', soul_path: '' })
    ensureDmThread(db, 'researcher')
    ensureDmThread(db, 'market-watch')
    ensureGroupThread(db, 'group:offsite-crew', 'Offsite crew', ['researcher', 'market-watch'])
    insertMessage(db, { threadId: 'group:offsite-crew', sender: 'researcher', kind: 'text', content: 'on it' })

    const rows = listConversations(db)
    expect(rows.map((r) => r.id)).toEqual(['dm:researcher', 'dm:market-watch', 'group:offsite-crew'])
    expect(rows[0]).toMatchObject({ kind: 'dm', title: 'Scout', emoji: '🔎' })
    const group = rows[2]!
    expect(group).toMatchObject({ kind: 'group', title: 'Offsite crew', emoji: '👥' })
    expect(group.members).toEqual(['researcher', 'market-watch'])
    expect(group.subtitle).toBe('Scout, Ticker')
    expect(group.last_message!.content).toBe('on it')
  })
})

describe('schema migrations', () => {
  const tempDb = () => join(mkdtempSync(join(tmpdir(), 'osb-db-')), 'test.db')

  it('stamps a fresh database with the current schema version', () => {
    const db = openDb(':memory:')
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(1)
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
  })

  it('adopts a v0.2 database (tables present, no version) without touching its rows', () => {
    const path = tempDb()
    // v0.2.x 建库的方式：直接建表，从不写版本号
    const legacy = new Database(path)
    legacy.exec(`CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '',
      emoji TEXT NOT NULL DEFAULT '🤖', soul_path TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`)
    legacy.prepare('INSERT INTO bots (id, name, created_at) VALUES (?, ?, ?)').run('researcher', 'Scout', 1)
    legacy.close()

    const migrated: [number, number][] = []
    const db = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[0, SCHEMA_VERSION]])
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(db.prepare('SELECT name FROM bots WHERE id = ?').get('researcher')).toMatchObject({ name: 'Scout' })
    // 基线里的其余表也补齐了
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'routines'`).get()).toBeTruthy()
    db.close()
  })

  it('is a no-op on a database that is already current', () => {
    const path = tempDb()
    openDb(path).close()
    const migrated: [number, number][] = []
    const db = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([])
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    db.close()
  })

  it('runs only the steps a database has not seen, each with its version bump', () => {
    const db = openDb(':memory:')
    upsertBot(db, scout)
    const addNickname: Migration = (d) => d.exec('ALTER TABLE bots ADD COLUMN nickname TEXT')
    const done: Migration[] = Array.from({ length: SCHEMA_VERSION }, () => () => { throw new Error('a step must not run twice') })
    const steps: Migration[] = [...done, addNickname]
    expect(runMigrations(db, steps)).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION + 1 })
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION + 1)
    expect(db.prepare('SELECT nickname FROM bots WHERE id = ?').get('researcher')).toMatchObject({ nickname: null })
  })

  it('leaves the version untouched when a step fails', () => {
    const db = openDb(':memory:')
    const broken: Migration[] = [...Array.from({ length: SCHEMA_VERSION }, () => () => {}), (d) => d.exec('THIS IS NOT SQL')]
    expect(() => runMigrations(db, broken)).toThrow()
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
  })

  it('gives a pre-merge m7-desktop database (v5 = settings) the workflows table it skipped', () => {
    const path = tempDb()
    const old = openDb(path)
    old.exec('DROP TABLE workflows; DROP TABLE settings;')
    old.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`)
    old.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('model', '"grok-4.7"', 1)
    old.pragma('user_version = 5')
    old.close()
    const db = openDb(path)
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflows'`).get()).toBeTruthy()
    expect(db.prepare('SELECT value FROM settings WHERE key = ?').get('model')).toEqual({ value: '"grok-4.7"' })
    db.close()
  })

  it('refuses a database written by a newer gateway', () => {
    const path = tempDb()
    const future = new Database(path)
    future.pragma(`user_version = ${SCHEMA_VERSION + 7}`)
    future.close()
    expect(() => openDb(path)).toThrow(/newer OpenSuperBot/)
  })

  it('migrates v25 databases to v26 with wiki_sync_state table', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(26)
    const path = tempDb()
    const initial = openDb(path)
    initial.exec('DROP TABLE IF EXISTS wiki_sync_state;')
    initial.pragma('user_version = 25')
    initial.close()

    const migrated: [number, number][] = []
    const upgraded = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[25, SCHEMA_VERSION]])
    expect(schemaVersion(upgraded)).toBe(SCHEMA_VERSION)
    upgraded
      .prepare('INSERT INTO wiki_sync_state (thread_id, last_synced_message_id, updated_at) VALUES (?, ?, ?)')
      .run('dm:researcher', 42, 1764000000000)
    expect(upgraded.prepare('SELECT * FROM wiki_sync_state WHERE thread_id = ?').get('dm:researcher')).toEqual({
      thread_id: 'dm:researcher',
      last_synced_message_id: 42,
      pending_taint: 0,
      updated_at: 1764000000000,
    })
    upgraded.close()
  })

  it('migrates v26 databases to v27 with proactive_clues, proactive_dream_state, and proactive_deferred tables and indexes', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(27)
    const path = tempDb()
    const initial = openDb(path)
    initial.exec(`
      DROP INDEX IF EXISTS idx_proactive_clues_bot;
      DROP TABLE IF EXISTS proactive_clues;
      DROP INDEX IF EXISTS idx_proactive_dream_bot;
      DROP TABLE IF EXISTS proactive_dream_state;
      DROP INDEX IF EXISTS idx_proactive_deferred_pending;
      DROP INDEX IF EXISTS idx_proactive_deferred_bot_delivered;
      DROP TABLE IF EXISTS proactive_deferred;
      DROP TABLE IF EXISTS proactive_thread_taint;
    `)
    initial.pragma('user_version = 26')
    initial.close()

    const migrated: [number, number][] = []
    const upgraded = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[26, SCHEMA_VERSION]])
    expect(schemaVersion(upgraded)).toBe(SCHEMA_VERSION)

    const tables = (
      upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name)
    expect(tables).toEqual(expect.arrayContaining([
      'proactive_clues',
      'proactive_dream_state',
      'proactive_deferred',
      'proactive_thread_taint',
    ]))

    const indexes = (
      upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((r) => r.name)
    expect(indexes).toEqual(expect.arrayContaining([
      'idx_proactive_clues_bot',
      'idx_proactive_dream_bot',
      'idx_proactive_deferred_pending',
      'idx_proactive_deferred_bot_delivered',
    ]))

    const clueCols = (
      upgraded.prepare('PRAGMA table_info(proactive_clues)').all() as { name: string }[]
    ).map((c) => c.name)
    expect(clueCols).toContain('last_proactive_message_id')

    upgraded
      .prepare(
        `INSERT INTO proactive_clues
           (bot_id, area_key, area_label, time_window, leaning, evidence, seen_count, source_tainted, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('researcher', 'package-deliveries', 'Package deliveries', '', 'stay_silent', 'No need to ping', 1, 0, 1000, 1000)
    expect(() =>
      upgraded
        .prepare(
          `INSERT INTO proactive_clues
             (bot_id, area_key, area_label, time_window, leaning, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('researcher', 'package-deliveries', 'Package deliveries', '', 'stay_silent', 2000, 2000),
    ).toThrow()

    upgraded
      .prepare(
        `INSERT INTO proactive_dream_state (proactive_message_id, bot_id, thread_id, evaluated_through_id, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(10, 'researcher', 'dm:researcher', 12, 2000)

    upgraded
      .prepare(
        `INSERT INTO proactive_deferred
           (bot_id, thread_id, routine_id, routine_name, routine_mode, kind, summary, payload_json, source_tainted, created_at, deliver_after, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run('researcher', 'dm:researcher', 1, 'Watch', 'watch', 'text', 'Summary', '{"text":"Summary"}', 1, 3000, 4000)

    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM proactive_clues').get()).toEqual({ n: 1 })
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM proactive_dream_state').get()).toEqual({ n: 1 })
    expect(upgraded.prepare('SELECT COUNT(*) AS n FROM proactive_deferred').get()).toEqual({ n: 1 })
    upgraded.close()
  })

  it('migrates v27 databases to v28 with flashback_state table', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(28)
    const path = tempDb()
    const initial = openDb(path)
    initial.exec('DROP TABLE IF EXISTS flashback_state;')
    initial.pragma('user_version = 27')
    initial.close()

    const migrated: [number, number][] = []
    const upgraded = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[27, SCHEMA_VERSION]])
    expect(schemaVersion(upgraded)).toBe(SCHEMA_VERSION)

    upgraded
      .prepare(
        `INSERT INTO flashback_state
           (thread_id, bot_id, last_recalled_at, last_user_message_id, recalled_items_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('dm:researcher', 'researcher', 1764000000000, 18, '{"wiki:project/aurora":1764000000000}', 1764000000000)

    expect(
      upgraded
        .prepare('SELECT * FROM flashback_state WHERE thread_id = ? AND bot_id = ?')
        .get('dm:researcher', 'researcher'),
    ).toEqual({
      thread_id: 'dm:researcher',
      bot_id: 'researcher',
      last_recalled_at: 1764000000000,
      last_user_message_id: 18,
      recalled_items_json: '{"wiki:project/aurora":1764000000000}',
      updated_at: 1764000000000,
    })

    // Primary key (thread_id, bot_id) enforces uniqueness
    expect(() =>
      upgraded
        .prepare('INSERT INTO flashback_state (thread_id, bot_id, updated_at) VALUES (?, ?, ?)')
        .run('dm:researcher', 'researcher', 1764000001000),
    ).toThrow()

    upgraded.close()
  })

  it.each([30, 31])('adds durable webhook receipts to a v%i database', (version) => {
    const path = tempDb()
    const initial = openDb(path)
    upsertBot(initial, { id: 'alice', name: 'Alice', role: '', emoji: '', soul_path: '' })
    initial.exec('DROP TABLE webhook_inbox')
    initial.pragma(`user_version = ${version}`)
    initial.close()
    const db = openDb(path)
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(db.prepare('SELECT id FROM webhook_inbox').all()).toEqual([])
    expect(db.prepare('SELECT name FROM bots WHERE id = ?').get('alice')).toEqual({ name: 'Alice' })
    db.close()
  })

  it('adds channel tables to v32 with no implicit grants and keeps existing installations', () => {
    const path = tempDb()
    const initial = openDb(path)
    initial.exec('DROP TABLE IF EXISTS channel_dedup; DROP TABLE IF EXISTS bot_channels; DROP TABLE IF EXISTS channel_accounts;')
    initial.pragma('user_version = 32')
    initial.close()

    const migrated: [number, number][] = []
    const upgraded = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[32, SCHEMA_VERSION]])
    expect(schemaVersion(upgraded)).toBe(SCHEMA_VERSION)

    upgraded
      .prepare(
        `INSERT INTO channel_accounts (id, kind, driver, label, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('ch-imsg-1', 'imessage', 'macos_local', 'Mac iMessage', 'connected', 1000, 1000)
    upsertBot(upgraded, { id: 'sorter', name: 'Sorter', role: '', emoji: '', soul_path: '' })
    upgraded.prepare('INSERT INTO bot_channels (bot_id, channel_id, created_at) VALUES (?, ?, ?)').run('sorter', 'ch-imsg-1', 1000)
    expect(upgraded.prepare('SELECT can_read, can_send FROM bot_channels').get()).toEqual({ can_read: 0, can_send: 0 })
    upgraded
      .prepare(`INSERT INTO channel_dedup (channel_id, external_id, seen_at) VALUES (?, ?, ?)`)
      .run('ch-imsg-1', 'msg-1', 1000)

    // Development builds already had channel tables before v33.
    upgraded.exec('UPDATE bot_channels SET can_read = 1')
    upgraded.prepare('UPDATE channel_accounts SET cursor_json = ?').run('{"rowid":42}')
    upgraded.pragma('user_version = 31')
    upgraded.close()
    const existing = openDb(path)
    expect(existing.prepare('SELECT cursor_json FROM channel_accounts').get()).toEqual({ cursor_json: '{"rowid":42}' })
    expect(existing.prepare('SELECT can_read, can_send FROM bot_channels').get()).toEqual({ can_read: 1, can_send: 0 })
    expect(existing.prepare('SELECT external_id FROM channel_dedup').get()).toEqual({ external_id: 'msg-1' })
    expect(existing.prepare('SELECT id FROM webhook_inbox').all()).toEqual([])
    existing.close()
  })
})

describe('the per-teammate shell switch (schema v4)', () => {
  it('is off until the operator turns it on, and flips back', async () => {
    const { openDb, setBotShell, botShellEnabled, upsertBot, SCHEMA_VERSION } = await import('../src/db.js')
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(4)
    const db = openDb(':memory:')
    upsertBot(db, { id: 'bob', name: 'Bob', role: '', emoji: '', soul_path: '' })
    expect(botShellEnabled(db, 'bob')).toBe(false)
    expect(setBotShell(db, 'bob', true)).toBe(true)
    expect(botShellEnabled(db, 'bob')).toBe(true)
    expect((db.prepare('SELECT * FROM bots WHERE id = ?').get('bob') as { shell_enabled: number }).shell_enabled).toBe(1)
    expect(setBotShell(db, 'bob', false)).toBe(true)
    expect(botShellEnabled(db, 'bob')).toBe(false)
    expect(setBotShell(db, 'nobody', true)).toBe(false)
  })
})

describe('schema v29 and v30 migrations', () => {
  it('migrates v28 databases to v29 and persists enabled + allowedApps safely', async () => {
    const { openDb, getBotDesktopAx, setBotDesktopAx, upsertBot, SCHEMA_VERSION, schemaVersion } = await import('../src/db.js')
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(29)

    const path = join(mkdtempSync(join(tmpdir(), 'osb-v29-')), 'opensuperbot.db')
    const initial = openDb(path)
    // Simulate a genuine v28 DB without the two v29 columns
    initial.exec('ALTER TABLE bots DROP COLUMN desktop_ax_enabled; ALTER TABLE bots DROP COLUMN desktop_ax_apps_json;')
    initial.pragma('user_version = 28')
    initial.close()

    const migrated: [number, number][] = []
    const db = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[28, SCHEMA_VERSION]])
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)

    upsertBot(db, { id: 'alice', name: 'Alice', role: '', emoji: '', soul_path: '' })
    expect(getBotDesktopAx(db, 'alice')).toEqual({ enabled: false, allowedApps: [] })

    expect(setBotDesktopAx(db, 'alice', { enabled: true, allowedApps: ['Notes', 'Finder'] })).toBe(true)
    expect(getBotDesktopAx(db, 'alice')).toEqual({ enabled: true, allowedApps: ['Notes', 'Finder'] })

    expect(setBotDesktopAx(db, 'alice', { enabled: false })).toBe(true)
    expect(getBotDesktopAx(db, 'alice')).toEqual({ enabled: false, allowedApps: ['Notes', 'Finder'] })

    expect(setBotDesktopAx(db, 'missing', { enabled: true })).toBe(false)
    expect(getBotDesktopAx(db, 'missing')).toEqual({ enabled: false, allowedApps: [] })

    // Malformed JSON degrades safely to empty array
    db.prepare('UPDATE bots SET desktop_ax_apps_json = ? WHERE id = ?').run('{not-json', 'alice')
    expect(getBotDesktopAx(db, 'alice')).toEqual({ enabled: false, allowedApps: [] })

    db.close()
  })
})

describe('routine workflow reference (schema v30)', () => {
  it('adds workflow_id to an existing routine without changing its schedule or webhook key', async () => {
    const { createRoutine } = await import('../src/routines.js')
    const path = join(mkdtempSync(join(tmpdir(), 'osb-v30-')), 'opensuperbot.db')
    const initial = openDb(path)
    upsertBot(initial, { id: 'alice', name: 'Alice', role: '', emoji: '', soul_path: '' })
    const routine = createRoutine(initial, {
      botId: 'alice', name: 'Issue intake', cron: '', instructions: 'summarize new issues', webhook: true,
    })
    initial.exec('ALTER TABLE routines DROP COLUMN workflow_id;')
    initial.pragma('user_version = 29')
    initial.close()

    const migrated: [number, number][] = []
    const db = openDb(path, { onMigrate: (from, to) => migrated.push([from, to]) })
    expect(migrated).toEqual([[29, SCHEMA_VERSION]])
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(db.prepare('SELECT name, cron, instructions, enabled, webhook_key, workflow_id FROM routines WHERE id = ?').get(routine.id))
      .toMatchObject({
        name: 'Issue intake', cron: '', instructions: 'summarize new issues', enabled: 1,
        webhook_key: routine.webhook_key, workflow_id: null,
      })
    db.close()
  })
})
