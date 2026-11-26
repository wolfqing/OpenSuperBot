import { execFile as nodeExecFile } from 'node:child_process'
import { existsSync, watch as nodeWatch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import type { Db } from '../db.js'
import { extractImessageText } from './imessage-typedstream.js'
import { getChannelAccount, handlesMatch, normalizeHandle, updateChannelCursor } from './store.js'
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

/**
 * Positional-argv AppleScript: NEVER interpolates recipient handle or message body into script code.
 * First attempts sending to the verified existing chat GUID; falls back to the iMessage participant handle.
 */
export const IMESSAGE_SEND_APPLESCRIPT = [
  'on run argv',
  '  set targetChatGuid to item 1 of argv',
  '  set targetHandle to item 2 of argv',
  '  set msgText to item 3 of argv',
  '  tell application "Messages"',
  '    if targetChatGuid is not "" then',
  '      try',
  '        set targetChat to chat id targetChatGuid',
  '        send msgText to targetChat',
  '        return "sent:chat"',
  '      end try',
  '    end if',
  '    set targetService to 1st account whose service type = iMessage',
  '    set targetBuddy to participant targetHandle of targetService',
  '    send msgText to targetBuddy',
  '    return "sent:buddy"',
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
          const combined = [stderr?.trim(), err.message].filter(Boolean).join(' — ')
          const wrapped = new Error(combined || 'osascript failed') as Error & { code?: string | number; stderr?: string }
          wrapped.code = (err as { code?: string | number }).code
          wrapped.stderr = stderr
          reject(wrapped)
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
  return /-1743|not authorized to send apple events|apple events|permission/i.test(msg)
}

function isGroupRow(row: { style?: number | null; guid?: string | null }): boolean {
  if (row.style === CHAT_STYLE_GROUP) return true
  if (typeof row.guid === 'string' && /;\+;/.test(row.guid)) return true
  return false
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

  function probeFullDiskAccess(): { ok: boolean; state: 'granted' | 'denied'; detail?: string } {
    if (platform !== 'darwin') {
      return { ok: false, state: 'denied', detail: 'Local iMessage is only supported on macOS.' }
    }
    if (!existsSync(chatDbPath)) {
      return {
        ok: false,
        state: 'denied',
        detail: `Messages database not found at ${chatDbPath}. Open Messages.app once or grant Full Disk Access.`,
      }
    }
    try {
      withChatDb((chatDb) => {
        chatDb.prepare('SELECT ROWID FROM message LIMIT 1').get()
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
        state: 'denied',
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async function probeAutomationMessages(): Promise<{ ok: boolean; state: 'granted' | 'denied'; detail?: string }> {
    if (platform !== 'darwin') {
      return { ok: false, state: 'denied', detail: 'Local iMessage is only supported on macOS.' }
    }
    try {
      await execFileImpl('osascript', ['-e', IMESSAGE_PROBE_APPLESCRIPT], { timeout: 8_000 })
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
        state: 'denied',
        detail: err instanceof Error ? err.message : String(err),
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

    if (checkOpts?.probeAutomation) {
      const auto = await probeAutomationMessages()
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
        status: 'needs_permission',
        detail: fda.detail,
        permissions: lastPermissions,
        platformSupported: true,
      }
      return currentHealth
    }

    if (checkOpts?.probeAutomation && automationState === 'denied') {
      currentHealth = {
        ok: false,
        status: 'needs_permission',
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
    if (!connected || platform !== 'darwin') return
    const account = getChannelAccount(db, channelId)
    if (!account) return

    try {
      withChatDb((chatDb) => {
        const storedLast = account.cursor.lastRowId
        if (storedLast === undefined) {
          const maxRow = chatDb.prepare('SELECT COALESCE(MAX(ROWID), 0) AS max_id FROM message').get() as {
            max_id: number
          }
          updateChannelCursor(db, channelId, { lastRowId: maxRow.max_id }, now())
          return
        }

        const rows = chatDb
          .prepare(
            `SELECT
               m.ROWID AS rowid,
               m.guid AS msg_guid,
               m.text AS text,
               m.attributedBody AS attributed_body,
               m.date AS date,
               m.is_from_me AS is_from_me,
               COALESCE(m.associated_message_type, 0) AS assoc_type,
               c.guid AS chat_guid,
               c.chat_identifier AS chat_identifier,
               c.display_name AS display_name,
               c.style AS chat_style,
               h.id AS sender_handle
             FROM message m
             JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
             JOIN chat c ON c.ROWID = cmj.chat_id
             LEFT JOIN handle h ON h.ROWID = m.handle_id
             WHERE m.ROWID > ?
             ORDER BY m.ROWID ASC
             LIMIT 100`,
          )
          .all(storedLast) as {
          rowid: number
          msg_guid: string | null
          text: string | null
          attributed_body: Buffer | null
          date: number | null
          is_from_me: number | null
          assoc_type: number
          chat_guid: string
          chat_identifier: string | null
          display_name: string | null
          chat_style: number | null
          sender_handle: string | null
        }[]

        if (!rows.length) return

        const attachmentsByMsg = loadAttachmentsByMessageIds(
          chatDb,
          rows.map((r) => r.rowid),
        )

        let highestRowId = storedLast
        for (const r of rows) {
          if (r.rowid > highestRowId) highestRowId = r.rowid
          // Skip tapback reactions (2000..3005)
          if (r.assoc_type !== 0) continue
          const text = extractImessageText(r.text, r.attributed_body)
          const attachments = attachmentsByMsg.get(r.rowid) ?? []
          if (!text && attachments.length === 0) continue

          const group = isGroupRow({ style: r.chat_style, guid: r.chat_guid })
          const senderId = r.sender_handle?.trim() || r.chat_identifier?.trim() || r.chat_guid
          const inbound: InboundMessage = {
            channelId,
            kind: 'imessage',
            chatId: r.chat_guid,
            ...(r.display_name?.trim() ? { chatName: r.display_name.trim() } : {}),
            senderId,
            isFromMe: r.is_from_me === 1,
            isGroup: group,
            text,
            attachments,
            timestamp: appleDateToUnixMs(r.date) || now(),
            externalId: r.msg_guid || `rowid:${r.rowid}`,
          }
          for (const listener of listeners) {
            try {
              listener(inbound)
            } catch (err) {
              console.warn('[channels:imessage] listener error:', err)
            }
          }
        }

        if (highestRowId > storedLast) {
          updateChannelCursor(db, channelId, { lastRowId: highestRowId }, now())
        }
      })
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
      }
    }
  }

  function scheduleDebouncedPoll(): void {
    if (debounceTimer) return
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
    stopWatchers()
    const health = await healthCheck({ probeAutomation: false })
    if (!health.ok) {
      connected = false
      return health
    }
    connected = true

    // Initialize or catch up cursor synchronously on connect
    pollNewMessages()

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
    const limit = Math.min(200, Math.max(1, callOpts?.limit ?? 40))
    const includeGroups = callOpts?.includeGroups === true
    return withChatDb((chatDb) => {
      const rows = chatDb
        .prepare(
          `SELECT
             c.ROWID AS chat_rowid,
             c.guid AS chat_guid,
             c.chat_identifier AS chat_identifier,
             c.display_name AS display_name,
             c.service_name AS service_name,
             c.style AS chat_style,
             MAX(m.date) AS last_date,
             (
               SELECT m2.text FROM message m2
               JOIN chat_message_join cmj2 ON cmj2.message_id = m2.ROWID
               WHERE cmj2.chat_id = c.ROWID AND COALESCE(m2.associated_message_type, 0) = 0
               ORDER BY m2.date DESC, m2.ROWID DESC LIMIT 1
             ) AS last_text,
             (
               SELECT m2.attributedBody FROM message m2
               JOIN chat_message_join cmj2 ON cmj2.message_id = m2.ROWID
               WHERE cmj2.chat_id = c.ROWID AND COALESCE(m2.associated_message_type, 0) = 0
               ORDER BY m2.date DESC, m2.ROWID DESC LIMIT 1
             ) AS last_body
           FROM chat c
           LEFT JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
           LEFT JOIN message m ON m.ROWID = cmj.message_id
           GROUP BY c.ROWID
           ORDER BY last_date DESC, c.ROWID DESC
           LIMIT ?`,
        )
        .all(limit * 2) as {
        chat_rowid: number
        chat_guid: string
        chat_identifier: string | null
        display_name: string | null
        service_name: string | null
        chat_style: number | null
        last_date: number | null
        last_text: string | null
        last_body: Buffer | null
      }[]

      const out: ChannelChat[] = []
      for (const r of rows) {
        const group = isGroupRow({ style: r.chat_style, guid: r.chat_guid })
        if (group && !includeGroups) continue
        const handle = r.chat_identifier?.trim() || r.chat_guid
        const displayName = r.display_name?.trim() || handle
        const preview = extractImessageText(r.last_text, r.last_body)
        out.push({
          chatId: r.chat_guid,
          handle,
          displayName,
          isGroup: group,
          ...(r.service_name ? { service: r.service_name } : {}),
          lastMessageAt: r.last_date ? appleDateToUnixMs(r.last_date) : null,
          ...(preview ? { lastMessagePreview: preview.slice(0, 240) } : {}),
        })
        if (out.length >= limit) break
      }
      return out
    })
  }

  async function resolveVerifiedTarget(
    to: string,
    targetOpts?: { allowGroups?: boolean },
  ): Promise<ResolvedChannelTarget | null> {
    const query = to.trim()
    if (!query) return null
    const allowGroups = targetOpts?.allowGroups === true

    return withChatDb((chatDb) => {
      const rows = chatDb
        .prepare(
          `SELECT guid, chat_identifier, display_name, service_name, style
           FROM chat
           ORDER BY ROWID DESC`,
        )
        .all() as {
        guid: string
        chat_identifier: string | null
        display_name: string | null
        service_name: string | null
        style: number | null
      }[]

      // Prefer iMessage service over SMS when a handle has both chats
      let fallbackSms: ResolvedChannelTarget | null = null
      for (const r of rows) {
        const group = isGroupRow({ style: r.style, guid: r.guid })
        if (group && !allowGroups) continue
        const handle = r.chat_identifier?.trim() || r.guid
        const matched =
          r.guid === query ||
          handlesMatch(r.guid, query) ||
          handlesMatch(handle, query)
        if (!matched) continue

        const resolved: ResolvedChannelTarget = {
          chatGuid: r.guid,
          handle,
          displayName: r.display_name?.trim() || handle,
          isGroup: group,
          ...(r.service_name ? { service: r.service_name } : {}),
        }
        if ((r.service_name ?? '').toLowerCase() === 'imessage') {
          return resolved
        }
        if (!fallbackSms) fallbackSms = resolved
      }
      return fallbackSms
    })
  }

  async function readMessages(
    chatId: string,
    callOpts?: { limit?: number; beforeTimestamp?: number },
  ): Promise<ChannelMessage[]> {
    const limit = Math.min(100, Math.max(1, callOpts?.limit ?? 20))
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
             COALESCE(m.associated_message_type, 0) AS assoc_type,
             c.guid AS chat_guid,
             c.chat_identifier AS chat_identifier,
             h.id AS sender_handle
           FROM message m
           JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
           JOIN chat c ON c.ROWID = cmj.chat_id
           LEFT JOIN handle h ON h.ROWID = m.handle_id
           WHERE c.guid = ? AND COALESCE(m.associated_message_type, 0) = 0
           ORDER BY m.date DESC, m.ROWID DESC
           LIMIT ?`,
        )
        .all(chatId, limit) as {
        rowid: number
        msg_guid: string | null
        text: string | null
        attributed_body: Buffer | null
        date: number | null
        is_from_me: number | null
        assoc_type: number
        chat_guid: string
        chat_identifier: string | null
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
          senderId: r.is_from_me === 1 ? 'me' : (r.sender_handle?.trim() || r.chat_identifier?.trim() || 'unknown'),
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
    const text = input.text.trim()
    if (!text) return { status: 'failed', error: 'Message text cannot be empty.' }

    // Re-verify existing 1:1 target in chat.db when chatGuid is not supplied (and ensure it is not a group in v1)
    let chatGuid = input.chatGuid?.trim() || ''
    let handle = normalizeHandle(input.to)
    if (!chatGuid) {
      const target = await resolveVerifiedTarget(input.to, { allowGroups: false })
      if (!target) {
        return {
          status: 'failed',
          error: `Recipient "${input.to}" is not a verified existing 1:1 chat in Messages.app.`,
        }
      }
      chatGuid = target.chatGuid
      handle = target.handle
    }
    if (!handle) {
      return { status: 'failed', error: 'Invalid recipient handle.' }
    }

    try {
      await execFileImpl(
        'osascript',
        ['-e', IMESSAGE_SEND_APPLESCRIPT, '--', chatGuid, handle, text],
        { timeout: 12_000 },
      )
      return {
        status: 'succeeded',
        summary: `Sent iMessage to ${handle} (${text.slice(0, 60)}${text.length > 60 ? '…' : ''})`,
      }
    } catch (err) {
      if (isAutomationDeniedError(err)) {
        lastPermissions = { ...lastPermissions, automationMessages: 'denied' }
        return {
          status: 'failed',
          error: 'Automation permission for Messages.app was denied. Grant it in System Settings → Privacy & Security → Automation.',
        }
      }
      return {
        status: 'uncertain',
        detail: err instanceof Error ? err.message : String(err),
      }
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
    resolveVerifiedTarget,
    sendMessage,
  }
}
