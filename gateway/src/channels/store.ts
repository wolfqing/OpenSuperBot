import { randomUUID } from 'node:crypto'
import type { Db } from '../db.js'
import type {
  BotChannelGrant,
  BotChannelGrantInput,
  ChannelAccount,
  ChannelAccountRow,
  ChannelConfig,
  ChannelCursor,
  ChannelDriverKind,
  ChannelKind,
  ChannelStatus,
} from './types.js'

const CHAT_GUID_PREFIX_RE = /^(?:iMessage|SMS|any);-;/i
const GROUP_GUID_RE = /^[^;]+;\+;/
const UNSAFE_HANDLE_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/
const PHONE_LIKE_RE = /^[+\d][\d\s().-]{5,}$/
const DEFAULT_POLL_INTERVAL_MS = 2_500
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 60_000
const MAX_ALLOWLIST_ENTRIES = 500
const MAX_HANDLE_CHARS = 256
const MAX_DEDUP_RETENTION_MS = 14 * 24 * 60 * 60_000

export function whatsappPhone(input: string): string | null {
  const phone = input.replace(/[ ()-]/g, '')
  return /^\+[1-9]\d{5,14}$/.test(phone) ? phone : null
}

export function whatsappJid(phone: string): string {
  return `${phone.slice(1)}@s.whatsapp.net`
}

/**
 * Strips iMessage 1:1 chat GUID prefixes (e.g. `iMessage;-;+14155550199` -> `+14155550199`).
 * Group chat GUIDs (`iMessage;+;chat...`) are kept intact so they cannot collide with 1:1 handles.
 */
export function extractHandleFromChatId(raw: string): string {
  return raw.trim().replace(CHAT_GUID_PREFIX_RE, '').trim()
}

/**
 * Produces a canonical handle string for allowlist matching:
 * - Emails are lowercased.
 * - Phone numbers strip spaces, dashes, parentheses, and dots while preserving a leading `+`.
 * - Group chat GUIDs are opaque and case-sensitive.
 */
export function normalizeHandle(raw: string): string {
  if (raw.trim().length > MAX_HANDLE_CHARS || UNSAFE_HANDLE_RE.test(raw)) return ''
  if (GROUP_GUID_RE.test(raw.trim())) return raw.trim()
  const cleaned = extractHandleFromChatId(raw)
  if (!cleaned || GROUP_GUID_RE.test(cleaned)) return ''
  if (cleaned.includes('@')) {
    return cleaned.toLowerCase()
  }
  if (PHONE_LIKE_RE.test(cleaned) && !/[a-zA-Z]/.test(cleaned)) {
    const hasPlus = cleaned.startsWith('+')
    const digits = cleaned.replace(/\D/g, '')
    if (digits.length >= 6) {
      return `${hasPlus ? '+' : ''}${digits}`
    }
  }
  return cleaned.toLowerCase()
}

function isPhoneNormalized(h: string): boolean {
  return /^\+?\d{6,16}$/.test(h)
}

export function handlesMatch(a: string, b: string): boolean {
  const na = normalizeHandle(a)
  const nb = normalizeHandle(b)
  if (!na || !nb) return false
  if (na === nb) return true
  if (isPhoneNormalized(na) && isPhoneNormalized(nb)) {
    return na.replace(/^\+/, '') === nb.replace(/^\+/, '')
  }
  return false
}

export function normalizeAllowlist(entries: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of entries) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    const norm = normalizeHandle(raw)
    if (!norm) continue
    const dedupKey = isPhoneNormalized(norm) ? norm.replace(/^\+/, '') : norm
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    out.push(isPhoneNormalized(norm) ? norm : trimmed)
    if (out.length >= MAX_ALLOWLIST_ENTRIES) break
  }
  return out
}

/**
 * Zero default exposure: an empty allowlist NEVER matches any contact or chat.
 */
export function isHandleAllowlisted(candidate: string, allowlist: readonly string[]): boolean {
  if (!candidate || allowlist.length === 0) return false
  return allowlist.some((allowed) => handlesMatch(candidate, allowed))
}

export function parseChannelConfig(raw: string | null | undefined): ChannelConfig {
  if (!raw) return { allowlist: [], allowGroups: false, pollIntervalMs: DEFAULT_POLL_INTERVAL_MS }
  try {
    const parsed = JSON.parse(raw) as Partial<ChannelConfig>
    const allowlist = Array.isArray(parsed.allowlist)
      ? normalizeAllowlist(parsed.allowlist.filter((x): x is string => typeof x === 'string'))
      : []
    const allowGroups = parsed.allowGroups === true
    const rawPoll = typeof parsed.pollIntervalMs === 'number' && Number.isFinite(parsed.pollIntervalMs)
      ? Math.floor(parsed.pollIntervalMs)
      : DEFAULT_POLL_INTERVAL_MS
    const pollIntervalMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, rawPoll))
    const operatorHandles = Array.isArray(parsed.operatorHandles)
      ? normalizeAllowlist(parsed.operatorHandles.filter((x): x is string => typeof x === 'string'))
      : undefined
    return {
      allowlist,
      allowGroups,
      pollIntervalMs,
      ...(operatorHandles?.length ? { operatorHandles } : {}),
    }
  } catch {
    return { allowlist: [], allowGroups: false, pollIntervalMs: DEFAULT_POLL_INTERVAL_MS }
  }
}

export function parseChannelCursor(raw: string | null | undefined): ChannelCursor {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as Partial<ChannelCursor>
    const wa = parsed.whatsapp
    if (wa && typeof wa.phone === 'string' && whatsappPhone(wa.phone) === wa.phone
      && typeof wa.binding === 'string' && wa.binding) {
      return { whatsapp: { phone: wa.phone, binding: wa.binding } }
    }
    if (typeof parsed.lastRowId === 'number' && Number.isFinite(parsed.lastRowId) && parsed.lastRowId >= 0) {
      return { lastRowId: Math.floor(parsed.lastRowId) }
    }
    return {}
  } catch {
    return {}
  }
}

function hydrateAccount(row: ChannelAccountRow): ChannelAccount {
  return {
    id: row.id,
    kind: row.kind,
    driver: row.driver,
    label: row.label,
    status: row.status,
    config: parseChannelConfig(row.config_json),
    cursor: parseChannelCursor(row.cursor_json),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listChannelAccounts(db: Db): ChannelAccount[] {
  const rows = db
    .prepare('SELECT * FROM channel_accounts ORDER BY created_at ASC, id ASC')
    .all() as ChannelAccountRow[]
  return rows.map(hydrateAccount)
}

export function getChannelAccount(db: Db, id: string): ChannelAccount | null {
  const row = db
    .prepare('SELECT * FROM channel_accounts WHERE id = ?')
    .get(id) as ChannelAccountRow | undefined
  return row ? hydrateAccount(row) : null
}

export function createChannelAccount(
  db: Db,
  input: {
    id?: string
    kind: ChannelKind
    driver: ChannelDriverKind
    label?: string
    status?: ChannelStatus
    config?: Partial<ChannelConfig>
    now?: number
  },
): ChannelAccount {
  const at = input.now ?? Date.now()
  const id = input.id?.trim() || `ch-${input.kind}-${randomUUID().slice(0, 8)}`
  const label = (input.label ?? '').trim().slice(0, 120) || (input.kind === 'imessage' ? 'iMessage (macOS)' : input.kind)
  const config: ChannelConfig = {
    allowlist: normalizeAllowlist(input.config?.allowlist ?? []),
    allowGroups: input.config?.allowGroups === true,
    pollIntervalMs:
      typeof input.config?.pollIntervalMs === 'number' && Number.isFinite(input.config.pollIntervalMs)
        ? Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.floor(input.config.pollIntervalMs)))
        : DEFAULT_POLL_INTERVAL_MS,
    ...(input.config?.operatorHandles?.length
      ? { operatorHandles: normalizeAllowlist(input.config.operatorHandles) }
      : {}),
  }
  const status: ChannelStatus = input.status ?? 'disconnected'
  db.prepare(
    `INSERT INTO channel_accounts (id, kind, driver, label, status, config_json, cursor_json, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', NULL, ?, ?)`,
  ).run(id, input.kind, input.driver, label, status, JSON.stringify(config), at, at)
  return getChannelAccount(db, id)!
}

export function updateChannelAccount(
  db: Db,
  id: string,
  patch: {
    label?: string
    status?: ChannelStatus
    config?: Partial<ChannelConfig>
    lastError?: string | null
    now?: number
  },
): ChannelAccount | null {
  const existing = getChannelAccount(db, id)
  if (!existing) return null
  const at = patch.now ?? Date.now()
  const nextLabel = patch.label !== undefined ? patch.label.trim().slice(0, 120) || existing.label : existing.label
  const nextStatus = patch.status ?? existing.status
  const nextLastError = patch.lastError !== undefined ? patch.lastError : existing.lastError
  const nextConfig: ChannelConfig = patch.config
    ? {
        allowlist:
          patch.config.allowlist !== undefined
            ? normalizeAllowlist(patch.config.allowlist)
            : existing.config.allowlist,
        allowGroups:
          patch.config.allowGroups !== undefined ? patch.config.allowGroups === true : existing.config.allowGroups === true,
        pollIntervalMs:
          patch.config.pollIntervalMs !== undefined && Number.isFinite(patch.config.pollIntervalMs)
            ? Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.floor(patch.config.pollIntervalMs)))
            : (existing.config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
        ...(patch.config.operatorHandles !== undefined
          ? patch.config.operatorHandles.length
            ? { operatorHandles: normalizeAllowlist(patch.config.operatorHandles) }
            : {}
          : existing.config.operatorHandles?.length
            ? { operatorHandles: existing.config.operatorHandles }
            : {}),
      }
    : existing.config

  db.prepare(
    `UPDATE channel_accounts
     SET label = ?, status = ?, config_json = ?, last_error = ?, updated_at = ?
     WHERE id = ?`,
  ).run(nextLabel, nextStatus, JSON.stringify(nextConfig), nextLastError, at, id)
  return getChannelAccount(db, id)
}

export function updateChannelCursor(db: Db, id: string, cursor: ChannelCursor, now = Date.now()): void {
  db.prepare(`UPDATE channel_accounts SET cursor_json = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify(cursor),
    now,
    id,
  )
}

// A fresh pairing must never inherit the prior account's contacts, grants or pending send approvals.
export function bindWhatsappAccount(db: Db, id: string, phone: string | null, now: number): void {
  const account = getChannelAccount(db, id)
  if (account?.kind !== 'whatsapp' || (account.cursor.whatsapp?.phone ?? null) === phone) return
  db.transaction(() => {
    setChannelBotGrants(db, id, [], now)
    updateChannelAccount(db, id, { config: { allowlist: [], allowGroups: false }, now })
    updateChannelCursor(db, id, phone ? { whatsapp: { phone, binding: randomUUID() } } : {}, now)
  })()
}

export function markChannelStatus(
  db: Db,
  id: string,
  status: ChannelStatus,
  lastError: string | null = null,
  now = Date.now(),
): void {
  db.prepare(`UPDATE channel_accounts SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`).run(
    status,
    lastError,
    now,
    id,
  )
}

export function deleteChannelAccount(db: Db, id: string): boolean {
  return db.transaction(() => {
    db.prepare('DELETE FROM bot_channels WHERE channel_id = ?').run(id)
    db.prepare('DELETE FROM channel_dedup WHERE channel_id = ?').run(id)
    const info = db.prepare('DELETE FROM channel_accounts WHERE id = ?').run(id)
    return info.changes > 0
  })()
}

export function listBotChannelGrants(db: Db, botId: string): BotChannelGrant[] {
  const rows = db
    .prepare(
      `SELECT bot_id, channel_id, can_read, can_send, created_at
       FROM bot_channels
       WHERE bot_id = ?
       ORDER BY channel_id ASC`,
    )
    .all(botId) as {
    bot_id: string
    channel_id: string
    can_read: number
    can_send: number
    created_at: number
  }[]
  return rows.map((r) => ({
    botId: r.bot_id,
    channelId: r.channel_id,
    canRead: r.can_read === 1,
    canSend: r.can_send === 1,
    createdAt: r.created_at,
  }))
}

export function listAllBotChannelGrants(
  db: Db,
): Record<string, { channelId: string; canRead: boolean; canSend: boolean }[]> {
  const rows = db
    .prepare(
      `SELECT bot_id, channel_id, can_read, can_send
       FROM bot_channels
       ORDER BY bot_id ASC, channel_id ASC`,
    )
    .all() as { bot_id: string; channel_id: string; can_read: number; can_send: number }[]
  const out: Record<string, { channelId: string; canRead: boolean; canSend: boolean }[]> = Object.create(null)
  for (const r of rows) {
    const list = out[r.bot_id] ?? []
    list.push({ channelId: r.channel_id, canRead: r.can_read === 1, canSend: r.can_send === 1 })
    out[r.bot_id] = list
  }
  return out
}

export function setBotChannelGrants(
  db: Db,
  botId: string,
  grants: readonly BotChannelGrantInput[],
  now = Date.now(),
): BotChannelGrant[] {
  const existingChannelIds = new Set(
    (db.prepare('SELECT id FROM channel_accounts').all() as { id: string }[]).map((r) => r.id),
  )
  const dedup = new Map<string, { canRead: boolean; canSend: boolean }>()
  for (const g of grants) {
    if (!g.channelId || !existingChannelIds.has(g.channelId)) continue
    const canSend = g.canSend === true
    const canRead = g.canRead === true || canSend
    if (!canRead && !canSend) continue
    dedup.set(g.channelId, { canRead, canSend })
  }
  db.transaction(() => {
    db.prepare('DELETE FROM bot_channels WHERE bot_id = ?').run(botId)
    const ins = db.prepare(
      `INSERT INTO bot_channels (bot_id, channel_id, can_read, can_send, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    for (const [channelId, perms] of dedup) {
      ins.run(botId, channelId, perms.canRead ? 1 : 0, perms.canSend ? 1 : 0, now)
    }
  })()
  return listBotChannelGrants(db, botId)
}

export function setChannelBotGrants(
  db: Db,
  channelId: string,
  grants: readonly { botId: string; canRead: boolean; canSend: boolean }[],
  now = Date.now(),
): void {
  const dedup = new Map<string, { canRead: boolean; canSend: boolean }>()
  for (const g of grants) {
    const botId = g.botId.trim()
    if (!botId) continue
    const canSend = g.canSend === true
    const canRead = g.canRead === true || canSend
    if (!canRead && !canSend) continue
    dedup.set(botId, { canRead, canSend })
  }
  db.transaction(() => {
    db.prepare('DELETE FROM bot_channels WHERE channel_id = ?').run(channelId)
    const ins = db.prepare(
      `INSERT INTO bot_channels (bot_id, channel_id, can_read, can_send, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    for (const [botId, perms] of dedup) {
      ins.run(botId, channelId, perms.canRead ? 1 : 0, perms.canSend ? 1 : 0, now)
    }
  })()
}

export function getBotChannelGrant(db: Db, botId: string, channelId: string): BotChannelGrant | null {
  const row = db
    .prepare(
      `SELECT bot_id, channel_id, can_read, can_send, created_at
       FROM bot_channels
       WHERE bot_id = ? AND channel_id = ?`,
    )
    .get(botId, channelId) as
    | { bot_id: string; channel_id: string; can_read: number; can_send: number; created_at: number }
    | undefined
  if (!row) return null
  return {
    botId: row.bot_id,
    channelId: row.channel_id,
    canRead: row.can_read === 1,
    canSend: row.can_send === 1,
    createdAt: row.created_at,
  }
}

export function listBotChannelsWithGrants(
  db: Db,
  botId: string,
): { account: ChannelAccount; canRead: boolean; canSend: boolean }[] {
  const rows = db
    .prepare(
      `SELECT c.*, b.can_read, b.can_send
       FROM channel_accounts c
       JOIN bot_channels b ON b.channel_id = c.id
       WHERE b.bot_id = ?
       ORDER BY c.created_at ASC, c.id ASC`,
    )
    .all(botId) as (ChannelAccountRow & { can_read: number; can_send: number })[]
  return rows.map((r) => ({
    account: hydrateAccount(r),
    canRead: r.can_read === 1,
    canSend: r.can_send === 1,
  }))
}

/**
 * Inserts `(channel_id, external_id)` into `channel_dedup`.
 * Returns `true` if newly seen, `false` if already processed (replay / echo).
 */
export function markChannelMessageSeen(
  db: Db,
  channelId: string,
  externalId: string,
  now = Date.now(),
): boolean {
  if (!externalId) return false
  const info = db
    .prepare(`INSERT OR IGNORE INTO channel_dedup (channel_id, external_id, seen_at) VALUES (?, ?, ?)`)
    .run(channelId, externalId, now)
  return info.changes > 0
}

export function pruneChannelDedup(db: Db, now = Date.now(), retentionMs = MAX_DEDUP_RETENTION_MS): number {
  const cutoff = now - Math.max(60_000, retentionMs)
  const info = db.prepare(`DELETE FROM channel_dedup WHERE seen_at < ?`).run(cutoff)
  return info.changes
}
