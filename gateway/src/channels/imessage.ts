import { execFile as nodeExecFile } from 'node:child_process'
import { existsSync, watch as nodeWatch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import type { Db } from '../db.js'
import { extractImessageText } from './imessage-typedstream.js'
import { sanitizeChannelText } from './sanitize.js'
import { getChannelAccount, handlesMatch, isHandleAllowlisted, normalizeHandle, updateChannelCursor } from './store.js'
import { MAX_SEND_TEXT_CHARS } from './types.js'
import type {
  ChannelAdapter,
  ChannelAttachmentMeta,
  ChannelChat,
  ChannelHealth,
  ChannelMessage,
  ChannelPermissions,
  InboundMessage,
  ResolvedChannelTarget,
  SendMessageInput,
  SendMessageResult,
} from './types.js'

const APPLE_EPOCH_MS = 978_307_200_000 // 2001-01-01T00:00:00.000Z
const DEFAULT_POLL_MS = 2_500
const CHAT_STYLE_GROUP = 43
const MAX_CHAT_DB_OPEN_TIMEOUT_MS = 2_000
const OSASCRIPT = '/usr/bin/osascript'

// A style flag or a handle-looking chat ID alone is not evidence of a 1:1 conversation.
const VERIFIED_CHAT = `c.service_name = 'iMessage' AND length(c.guid) BETWEEN 1 AND 256
  AND c.chat_identifier <> '' AND instr(c.chat_identifier, ';') = 0
  AND instr(c.chat_identifier, char(0)) = 0
  AND c.chat_identifier NOT GLOB ('*[' || char(1) || '-' || char(32) || char(127) || ']*')
  AND (
    (c.style = 45 AND c.guid = 'iMessage;-;' || c.chat_identifier
      AND (SELECT COUNT(*) FROM chat_handle_join j WHERE j.chat_id = c.ROWID) = 1
      AND EXISTS (SELECT 1 FROM chat_handle_join j JOIN handle p ON p.ROWID = j.handle_id
        WHERE j.chat_id = c.ROWID AND p.service = 'iMessage' AND p.id = c.chat_identifier COLLATE NOCASE))
    OR (c.style = 43 AND c.guid = 'iMessage;+;' || c.chat_identifier)
  )`
const VERIFIED_MESSAGE = `m.service = 'iMessage' AND COALESCE(m.associated_message_type, 0) = 0
  AND NOT EXISTS (SELECT 1 FROM chat_message_join other WHERE other.message_id = m.ROWID AND other.chat_id <> c.ROWID)
  AND (m.is_from_me = 1 OR (m.is_from_me = 0 AND h.service = 'iMessage' AND trim(h.id) <> ''
    AND EXISTS (SELECT 1 FROM chat_handle_join j WHERE j.chat_id = c.ROWID AND j.handle_id = h.ROWID)))`
const MESSAGE_TIME = `CASE WHEN abs(m.date) > 1e12 THEN m.date / 1000000 ELSE m.date * 1000 END`
const POLL_PAGE_SIZE = 100

function boundedLimit(raw: number | undefined, fallback: number, max: number): number {
  return raw !== undefined && Number.isFinite(raw) ? Math.min(max, Math.max(1, Math.floor(raw))) : fallback
}

/**
 * Positional-argv AppleScript: NEVER interpolates recipient handle or message body into script code.
 * Never retry by handle: a failed Apple event may already have sent the message.
 */
export const IMESSAGE_SEND_APPLESCRIPT = [
  'on run argv',
  '  set targetChatGuid to item 1 of argv',
  '  set msgText to item 2 of argv',
  '  tell application "Messages"',
  '    set targetChat to chat id targetChatGuid',
  '    if id of targetChat is not targetChatGuid then return "rejected:chat"',
  '    send msgText to targetChat',
  '    return "sent:chat"',
  '  end tell',
  'end run',
].join('\n')

export const IMESSAGE_PROBE_APPLESCRIPT = 'tell application "Messages" to get name'

export const MACOS_SYSTEM_SETTINGS_URLS = {
  full_disk_access: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
} as const

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  opts: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>

export type ImessageAdapterOptions = {
  db: Db
  channelId: string
  /** Defaults to `~/Library/Messages/chat.db` */
  chatDbPath?: string
  /** Override for tests; defaults to `process.platform` */
  platform?: string
  /** Override for tests */
  execFileImpl?: ExecFileFn
  /** Override for tests (set to null to disable fs.watch) */
  watchImpl?: typeof nodeWatch | null
  pollIntervalMs?: number
  now?: () => number
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      { timeout: opts.timeout ?? 12_000, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          // The child_process error includes the full command line, including the approved body.
          reject(new Error(isAutomationDeniedError(stderr) ? 'Apple events denied (-1743)' : 'osascript failed'))
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

export function appleDateToUnixMs(raw: number | bigint | null | undefined): number {
  if (raw === null || raw === undefined) return 0
  const n = typeof raw === 'bigint' ? Number(raw) : raw
  if (!Number.isFinite(n) || n === 0) return 0
  // High Sierra+ stores nanoseconds since 2001-01-01; older databases store seconds.
  if (Math.abs(n) > 1e12) {
    return Math.floor(n / 1_000_000) + APPLE_EPOCH_MS
  }
  return Math.floor(n * 1_000) + APPLE_EPOCH_MS
}

function isPermissionError(err: unknown): boolean {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : ''
  const msg = err instanceof Error ? err.message : String(err)
  return (
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'SQLITE_CANTOPEN' ||
    code === 'SQLITE_PERM' ||
    /operation not permitted|permission denied|unable to open database file|authorization denied/i.test(msg)
  )
}

function isAutomationDeniedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /(?:^|\s|\()-1743\b|not authorized to send apple events/i.test(msg)
}

export function createImessageAdapter(opts: ImessageAdapterOptions): ChannelAdapter {
  const { db, channelId } = opts
  const platform = opts.platform ?? process.platform
  const chatDbPath = opts.chatDbPath ?? join(homedir(), 'Library', 'Messages', 'chat.db')
  const execFileImpl = opts.execFileImpl ?? defaultExecFile
  const watchImpl = opts.watchImpl === undefined ? nodeWatch : opts.watchImpl
  const now = opts.now ?? (() => Date.now())

  const listeners = new Set<(msg: InboundMessage) => void>()
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let fsWatcher: FSWatcher | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let connected = false
  let generation = 0
  let lastPermissions: ChannelPermissions = {
    fullDiskAccess: 'unknown',
    automationMessages: 'unknown',
  }
  let currentHealth: ChannelHealth = {
    ok: false,
    status: platform === 'darwin' ? 'disconnected' : 'error',
    ...(platform !== 'darwin' ? { detail: 'Local iMessage is only supported on macOS.' } : {}),
    permissions: lastPermissions,
    platformSupported: platform === 'darwin',
  }

  /** Opens `chat.db` strictly read-only for the duration of `fn`, never blocking Messages.app WAL checkpoints. */
  function withChatDb<T>(fn: (chatDb: Database.Database) => T): T {
    if (platform !== 'darwin') {
      throw new Error('Local iMessage is only supported on macOS.')
    }
    const chatDb = new Database(chatDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: MAX_CHAT_DB_OPEN_TIMEOUT_MS,
    })
    try {
      chatDb.pragma('query_only = ON')
      chatDb.pragma('trusted_schema = OFF')
      return fn(chatDb)
    } finally {
      try {
        chatDb.close()
      } catch {
        // Ignore close error
      }
    }
  }

  function hasAttachmentTables(chatDb: Database.Database): boolean {
    const row = chatDb
      .prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('attachment', 'message_attachment_join')`,
      )
      .get() as { n: number }
    return row.n === 2
  }

  function loadAttachmentsByMessageIds(
    chatDb: Database.Database,
    messageRowIds: number[],
  ): Map<number, ChannelAttachmentMeta[]> {
    const out = new Map<number, ChannelAttachmentMeta[]>()
    if (!messageRowIds.length || !hasAttachmentTables(chatDb)) return out
    const placeholders = messageRowIds.map(() => '?').join(',')
    const rows = chatDb
      .prepare(
        `SELECT maj.message_id, a.guid, a.transfer_name, a.mime_type, a.total_bytes
         FROM message_attachment_join maj
         JOIN attachment a ON a.ROWID = maj.attachment_id
         WHERE maj.message_id IN (${placeholders})`,
      )
      .all(...messageRowIds) as {
      message_id: number
      guid: string | null
      transfer_name: string | null
      mime_type: string | null
      total_bytes: number | null
    }[]
    for (const r of rows) {
      const list = out.get(r.message_id) ?? []
      list.push({
        ...(r.guid ? { id: r.guid } : {}),
        ...(r.transfer_name ? { filename: r.transfer_name } : {}),
        ...(r.mime_type ? { mimeType: r.mime_type } : {}),
        ...(typeof r.total_bytes === 'number' && r.total_bytes >= 0 ? { sizeBytes: r.total_bytes } : {}),
      })
      out.set(r.message_id, list)
    }
    return out
  }

  function probeFullDiskAccess(): { ok: boolean; state: 'granted' | 'denied' | 'unknown'; detail?: string } {
    if (platform !== 'darwin') {
      return { ok: false, state: 'denied', detail: 'Local iMessage is only supported on macOS.' }
    }
    if (!existsSync(chatDbPath)) {
      return {
        ok: false,
        state: 'denied',
        detail: 'Messages database unavailable. Open Messages.app once or grant Full Disk Access.',
      }
    }
    try {
      withChatDb((chatDb) => {
        chatDb.prepare(`SELECT m.ROWID, m.guid, m.text, m.attributedBody, m.date, c.display_name
          FROM message m JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
          JOIN chat c ON c.ROWID = cmj.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
          WHERE ${VERIFIED_CHAT} AND ${VERIFIED_MESSAGE} LIMIT 0`).get()
      })
      return { ok: true, state: 'granted' }
    } catch (err) {
      if (isPermissionError(err)) {
        return {
          ok: false,
          state: 'denied',
          detail: 'Full Disk Access is required to read ~/Library/Messages/chat.db.',
        }
      }
      return {
        ok: false,
        state: 'unknown',
        detail: 'Messages database could not be read. Check the database format and try again.',
      }
    }
  }

  async function probeAutomationMessages(): Promise<{ ok: boolean; state: 'granted' | 'denied' | 'unknown'; detail?: string }> {
    if (platform !== 'darwin') {
      return { ok: false, state: 'denied', detail: 'Local iMessage is only supported on macOS.' }
    }
    try {
      await execFileImpl(OSASCRIPT, ['-e', IMESSAGE_PROBE_APPLESCRIPT], { timeout: 8_000 })
      return { ok: true, state: 'granted' }
    } catch (err) {
      if (isAutomationDeniedError(err)) {
        return {
          ok: false,
          state: 'denied',
          detail: 'Automation permission for Messages.app was denied. Allow OpenSuperBot under System Settings → Privacy & Security → Automation.',
        }
      }
      return {
        ok: false,
        state: 'unknown',
        detail: 'Messages.app did not respond to the Automation check.',
      }
    }
  }

  async function healthCheck(checkOpts?: { probeAutomation?: boolean }): Promise<ChannelHealth> {
    if (platform !== 'darwin') {
      currentHealth = {
        ok: false,
        status: 'error',
        detail: 'Local iMessage is only supported on macOS.',
        permissions: { fullDiskAccess: 'denied', automationMessages: 'denied' },
        platformSupported: false,
      }
      return currentHealth
    }

    const fda = probeFullDiskAccess()
    let automationState = lastPermissions.automationMessages
    let automationDetail: string | undefined

    if (fda.ok && checkOpts?.probeAutomation) {
      const started = generation
      const auto = await probeAutomationMessages()
      if (started !== generation) return currentHealth
      automationState = auto.state
      automationDetail = auto.detail
    }

    lastPermissions = {
      fullDiskAccess: fda.state,
      automationMessages: automationState,
    }

    if (!fda.ok) {
      currentHealth = {
        ok: false,
        status: fda.state === 'denied' ? 'needs_permission' : 'error',
        detail: fda.detail,
        permissions: lastPermissions,
        platformSupported: true,
      }
      return currentHealth
    }

    if (checkOpts?.probeAutomation && automationState !== 'granted') {
      currentHealth = {
        ok: false,
        status: automationState === 'denied' ? 'needs_permission' : 'error',
        detail: automationDetail ?? 'Automation permission for Messages.app is required to send messages.',
        permissions: lastPermissions,
        platformSupported: true,
      }
      return currentHealth
    }

    currentHealth = {
      ok: true,
      status: 'connected',
      permissions: lastPermissions,
      platformSupported: true,
    }
    return currentHealth
  }

  function pollNewMessages(): void {
    if (!connected || platform !== 'darwin' || !db.open) return
    try {
      const account = getChannelAccount(db, channelId)
      if (!account) return
      withChatDb((chatDb) => {
        const storedLast = account.cursor.lastRowId
        const maxRow = chatDb.prepare('SELECT COALESCE(MAX(ROWID), 0) FROM message').pluck().get() as number
        // On first connect and after a database reset, establish a new baseline without replaying history.
        if (storedLast === undefined || maxRow < storedLast) {
          updateChannelCursor(db, channelId, { lastRowId: maxRow }, now())
          return
        }
        if (storedLast === maxRow) return

        const rows = chatDb
          .prepare(
            `SELECT
               m.ROWID AS rowid,
               m.guid AS msg_guid,
               m.text AS text,
               m.attributedBody AS attributed_body,
               m.date AS date,
               c.guid AS chat_guid,
               c.display_name AS display_name,
               c.style AS chat_style,
               h.id AS sender_handle
             FROM message m
             JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
             JOIN chat c ON c.ROWID = cmj.chat_id
             LEFT JOIN handle h ON h.ROWID = m.handle_id
             WHERE m.ROWID > ? AND m.ROWID <= ? AND m.is_from_me = 0
               AND ${VERIFIED_CHAT} AND ${VERIFIED_MESSAGE}
             ORDER BY m.ROWID ASC
             LIMIT ?`,
          )
          .all(storedLast, maxRow, POLL_PAGE_SIZE) as {
          rowid: number
          msg_guid: string | null
          text: string | null
          attributed_body: Buffer | null
          date: number | null
          chat_guid: string
          display_name: string | null
          chat_style: number | null
          sender_handle: string | null
        }[]

        const attachmentsByMsg = loadAttachmentsByMessageIds(
          chatDb,
          rows.map((r) => r.rowid),
        )

        for (const r of rows) {
          const text = extractImessageText(r.text, r.attributed_body)
          const attachments = attachmentsByMsg.get(r.rowid) ?? []
          if (!text && attachments.length === 0) continue

          const group = r.chat_style === CHAT_STYLE_GROUP
          const senderId = r.sender_handle?.trim()
          if (!senderId) continue
          const inbound: InboundMessage = {
            channelId,
            kind: 'imessage',
            chatId: r.chat_guid,
            ...(r.display_name?.trim() ? { chatName: r.display_name.trim() } : {}),
            senderId,
            isFromMe: false,
            isGroup: group,
            text,
            attachments,
            timestamp: appleDateToUnixMs(r.date) || now(),
            externalId: r.msg_guid || `rowid:${r.rowid}`,
          }
          for (const listener of listeners) {
            try {
              listener(inbound)
            } catch {
              console.warn('[channels:imessage] listener error')
            }
          }
        }

        const highestRowId = rows.length === POLL_PAGE_SIZE ? rows[rows.length - 1]!.rowid : maxRow
        updateChannelCursor(db, channelId, { lastRowId: highestRowId }, now())
      })
      if (!currentHealth.ok && lastPermissions.automationMessages !== 'denied') {
        lastPermissions = { ...lastPermissions, fullDiskAccess: 'granted' }
        currentHealth = { ok: true, status: 'connected', permissions: lastPermissions, platformSupported: true }
      }
    } catch (err) {
      if (isPermissionError(err)) {
        lastPermissions = { ...lastPermissions, fullDiskAccess: 'denied' }
        currentHealth = {
          ok: false,
          status: 'needs_permission',
          detail: 'Lost Full Disk Access to ~/Library/Messages/chat.db.',
          permissions: lastPermissions,
          platformSupported: true,
        }
      } else {
        currentHealth = {
          ok: false, status: 'error', detail: 'Messages database could not be read.',
          permissions: lastPermissions, platformSupported: true,
        }
      }
    }
  }

  function scheduleDebouncedPoll(): void {
    if (!connected || debounceTimer) return
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      pollNewMessages()
    }, 250)
  }

  function stopWatchers(): void {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (fsWatcher) {
      try {
        fsWatcher.close()
      } catch {
        // Ignore
      }
      fsWatcher = null
    }
  }

  async function connect(): Promise<ChannelHealth> {
    const started = ++generation
    connected = false
    stopWatchers()
    const health = await healthCheck({ probeAutomation: false })
    if (started !== generation) return currentHealth
    if (!health.ok) {
      connected = false
      return health
    }
    connected = true

    // Initialize or catch up cursor synchronously on connect
    pollNewMessages()
    if (started !== generation || !currentHealth.ok) {
      connected = false
      return currentHealth
    }

    // Watch chat.db directory for chat.db-wal / chat.db changes
    if (watchImpl) {
      try {
        const walPath = `${chatDbPath}-wal`
        const watchTarget = existsSync(walPath) ? walPath : dirname(chatDbPath)
        fsWatcher = watchImpl(watchTarget, () => {
          scheduleDebouncedPoll()
        })
        fsWatcher.on('error', () => {
          // Fallback poll timer still covers updates cleanly
        })
      } catch {
        // Fallback poll timer still covers updates cleanly
      }
    }

    const account = getChannelAccount(db, channelId)
    const intervalMs =
      opts.pollIntervalMs !== undefined
        ? Math.max(20, opts.pollIntervalMs)
        : Math.max(500, account?.config.pollIntervalMs ?? DEFAULT_POLL_MS)
    pollTimer = setInterval(pollNewMessages, intervalMs)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()

    return currentHealth
  }

  async function disconnect(): Promise<void> {
    generation++
    connected = false
    stopWatchers()
    if (currentHealth.platformSupported) {
      currentHealth = {
        ...currentHealth,
        ok: false,
        status: 'disconnected',
      }
    }
  }

  async function listChats(callOpts?: { limit?: number; includeGroups?: boolean }): Promise<ChannelChat[]> {
    const limit = boundedLimit(callOpts?.limit, 40, 200)
    return withChatDb((chatDb) => {
      const rows = chatDb.prepare(`
        SELECT c.guid, c.chat_identifier, c.display_name, c.style,
               latest.date, latest.text, latest.attributedBody
        FROM chat c
        LEFT JOIN message latest ON latest.ROWID = (
          SELECT m.ROWID FROM chat_message_join cmj
          JOIN message m ON m.ROWID = cmj.message_id
          LEFT JOIN handle h ON h.ROWID = m.handle_id
          WHERE cmj.chat_id = c.ROWID AND ${VERIFIED_MESSAGE}
          ORDER BY ${MESSAGE_TIME} DESC, m.ROWID DESC LIMIT 1
        )
        WHERE ${VERIFIED_CHAT} AND (? OR c.style <> 43)
        ORDER BY CASE WHEN abs(latest.date) > 1e12 THEN latest.date / 1000000 ELSE latest.date * 1000 END DESC,
                 c.ROWID DESC LIMIT ?
      `).all(callOpts?.includeGroups === true ? 1 : 0, limit) as {
        guid: string
        chat_identifier: string
        display_name: string | null
        style: number
        date: number | null
        text: string | null
        attributedBody: Buffer | null
      }[]

      return rows.map((r) => {
        const isGroup = r.style === CHAT_STYLE_GROUP
        const handle = isGroup ? r.guid : r.chat_identifier
        const preview = sanitizeChannelText(extractImessageText(r.text, r.attributedBody), 240)
        return {
          chatId: r.guid, handle, displayName: r.display_name?.trim() || handle,
          isGroup, service: 'iMessage',
          lastMessageAt: r.date ? appleDateToUnixMs(r.date) : null,
          ...(preview ? { lastMessagePreview: preview } : {}),
        }
      })
    })
  }

  function resolveVerifiedTarget(
    to: string,
    targetOpts?: { allowGroups?: boolean },
  ): ResolvedChannelTarget | null {
    if (!normalizeHandle(to)) return null
    const query = to.trim()
    const byGuid = query.includes(';')
    return withChatDb((chatDb) => {
      const rows = chatDb.prepare(`
        SELECT c.guid, c.chat_identifier, c.display_name, c.style FROM chat c
        WHERE ${VERIFIED_CHAT} AND (? OR c.style <> 43) AND (? IS NULL OR c.guid = ?)
      `).all(targetOpts?.allowGroups === true ? 1 : 0, byGuid ? query : null, query) as {
        guid: string
        chat_identifier: string
        display_name: string | null
        style: number
      }[]
      let target: ResolvedChannelTarget | null = null
      for (const row of rows) {
        const isGroup = row.style === CHAT_STYLE_GROUP
        const handle = isGroup ? row.guid : row.chat_identifier
        if (!byGuid && (isGroup || !handlesMatch(handle, query))) continue
        if (target) return null // A normalized handle must identify exactly one chat.
        target = {
          chatGuid: row.guid, handle, displayName: row.display_name?.trim() || handle,
          isGroup, service: 'iMessage',
        }
      }
      return target
    })
  }

  async function readMessages(
    chatId: string,
    callOpts?: { limit?: number; beforeTimestamp?: number },
  ): Promise<ChannelMessage[]> {
    const limit = boundedLimit(callOpts?.limit, 20, 100)
    const before = callOpts?.beforeTimestamp
    if (before !== undefined && !Number.isFinite(before)) return []
    const beforeAppleMs = before === undefined ? null : before - APPLE_EPOCH_MS
    return withChatDb((chatDb) => {
      const rows = chatDb
        .prepare(
          `SELECT
             m.ROWID AS rowid,
             m.guid AS msg_guid,
             m.text AS text,
             m.attributedBody AS attributed_body,
             m.date AS date,
             m.is_from_me AS is_from_me,
             c.guid AS chat_guid,
             h.id AS sender_handle
           FROM message m
           JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
           JOIN chat c ON c.ROWID = cmj.chat_id
           LEFT JOIN handle h ON h.ROWID = m.handle_id
           WHERE c.guid = ? AND ${VERIFIED_CHAT} AND ${VERIFIED_MESSAGE}
             AND (? IS NULL OR ${MESSAGE_TIME} < ?)
           ORDER BY ${MESSAGE_TIME} DESC, m.ROWID DESC
           LIMIT ?`,
        )
        .all(chatId, beforeAppleMs, beforeAppleMs, limit) as {
        rowid: number
        msg_guid: string | null
        text: string | null
        attributed_body: Buffer | null
        date: number | null
        is_from_me: number | null
        chat_guid: string
        sender_handle: string | null
      }[]

      const attachmentsByMsg = loadAttachmentsByMessageIds(
        chatDb,
        rows.map((r) => r.rowid),
      )

      const messages: ChannelMessage[] = rows
        .map((r) => ({
          externalId: r.msg_guid || `rowid:${r.rowid}`,
          chatId: r.chat_guid,
          senderId: r.is_from_me === 1 ? 'me' : r.sender_handle!.trim(),
          isFromMe: r.is_from_me === 1,
          text: extractImessageText(r.text, r.attributed_body),
          attachments: attachmentsByMsg.get(r.rowid) ?? [],
          timestamp: appleDateToUnixMs(r.date),
        }))
        .filter((m) => m.text.length > 0 || m.attachments.length > 0)

      // Return chronological order (oldest -> newest) for LLM readability
      messages.reverse()
      return messages
    })
  }

  async function sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    if (platform !== 'darwin') {
      return { status: 'failed', error: 'Local iMessage sending is only supported on macOS.' }
    }
    const { text } = input
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_SEND_TEXT_CHARS || text.includes('\0')
      || Buffer.from(text).toString('utf8') !== text || input.replyToId !== undefined) {
      return { status: 'failed', error: 'Invalid or unsupported iMessage content.' }
    }

    let target: ResolvedChannelTarget | null
    try {
      target = resolveVerifiedTarget(input.to)
    } catch {
      return { status: 'failed', error: 'Could not verify the recipient in the Messages database.' }
    }
    const account = getChannelAccount(db, channelId)
    if (!target || target.isGroup || target.service !== 'iMessage' ||
      (input.chatGuid !== undefined && input.chatGuid !== target.chatGuid) ||
      !account || account.kind !== 'imessage' || account.driver !== 'macos_local' ||
      !isHandleAllowlisted(target.handle, account.config.allowlist)) {
      return { status: 'failed', error: 'Recipient is not an allowed, verified 1:1 iMessage chat.' }
    }

    const uncertain = { status: 'uncertain', detail: 'Sending was not confirmed. Check Messages before retrying.' } as const
    try {
      const { stdout } = await execFileImpl(
        OSASCRIPT,
        ['-e', IMESSAGE_SEND_APPLESCRIPT, '--', target.chatGuid, text],
        { timeout: 12_000 },
      )
      if (stdout.trim() === 'rejected:chat') {
        return { status: 'failed', error: 'Messages could not confirm the approved chat.' }
      }
      if (stdout.trim() !== 'sent:chat') return uncertain
      lastPermissions = { ...lastPermissions, automationMessages: 'granted' }
      currentHealth = { ...currentHealth, permissions: lastPermissions }
      return { status: 'succeeded', summary: 'Messages accepted the approved iMessage.' }
    } catch (err) {
      if (isAutomationDeniedError(err)) {
        lastPermissions = { ...lastPermissions, automationMessages: 'denied' }
        const error = 'Automation permission for Messages.app was denied. Grant it in System Settings → Privacy & Security → Automation.'
        currentHealth = { ok: false, status: 'needs_permission', detail: error, permissions: lastPermissions, platformSupported: true }
        return { status: 'failed', error }
      }
      return uncertain
    }
  }

  return {
    channelId,
    kind: 'imessage',
    driver: 'macos_local',
    connect,
    disconnect,
    status: () => currentHealth,
    healthCheck,
    onMessage: (handler) => {
      listeners.add(handler)
      return () => listeners.delete(handler)
    },
    listChats,
    readMessages,
    resolveVerifiedTarget: async (to, options) => resolveVerifiedTarget(to, options),
    sendMessage,
  }
}
