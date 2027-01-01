import type { Db } from '../db.js'
import type { Hub } from '../hub.js'
import { sanitizeChannelText } from './sanitize.js'
import {
  bindWhatsappAccount,
  getBotChannelGrant,
  getChannelAccount,
  handlesMatch,
  isHandleAllowlisted,
  listAllBotChannelGrants,
  listChannelAccounts,
  markChannelMessageSeen,
  markChannelStatus,
  pruneChannelDedup,
  whatsappPhone,
  whatsappJid,
} from './store.js'
import { CHANNEL_KINDS, MAX_SEND_TEXT_CHARS } from './types.js'
import type {
  ChannelAccount,
  ChannelAccountView,
  ChannelAdapter,
  ChannelAttachmentMeta,
  ChannelChat,
  ChannelHealth,
  ChannelMessage,
  ChannelsSnapshot,
  FrozenChannelExecution,
  InboundMessage,
  ResolvedChannelTarget,
  SendMessageResult,
} from './types.js'

const DEFAULT_SEND_TIMEOUT_MS = 15_000

type ReadOptions = { botId: string; limit?: number }
type Draft = { botId: string; to: string; text: string; replyToId?: string }
type AdapterEntry = {
  adapter: ChannelAdapter
  unsubscribe: () => void
  pending?: Promise<ChannelHealth | null>
  probing?: boolean
}

function validText(text: unknown): text is string {
  return typeof text === 'string' && text.length <= MAX_SEND_TEXT_CHARS && !!text.trim() && !text.includes('\0')
}

export function isFrozenChannelExecution(value: unknown): value is FrozenChannelExecution {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<FrozenChannelExecution>
  if (v.version !== 1 || v.kind !== 'channel_send' || !v.channelKind || !CHANNEL_KINDS.includes(v.channelKind)
    || typeof v.channelId !== 'string' || !v.channelId.trim() || typeof v.channelLabel !== 'string'
    || typeof v.operationId !== 'string' || !v.operationId.trim() || typeof v.to !== 'string' || !v.to.trim()
    || typeof v.chatGuid !== 'string' || !v.chatGuid.trim() || !validText(v.text)
    || (v.replyToId !== undefined && typeof v.replyToId !== 'string')) return false
  if (v.replyToId !== undefined) return false
  if (v.channelKind === 'whatsapp') {
    return typeof v.accountBinding === 'string' && !!v.accountBinding
      && whatsappPhone(v.to) === v.to && v.chatGuid === whatsappJid(v.to)
  }
  return v.channelKind === 'imessage' && /^iMessage;-;/.test(v.chatGuid) && handlesMatch(v.to, v.chatGuid)
}

function contact(account: ChannelAccount, value: string): string {
  if (account.kind !== 'whatsapp') return value
  const phone = value.replace(/^([1-9]\d{5,14})@s\.whatsapp\.net$/, '+$1')
  return whatsappPhone(phone) ?? ''
}

function allowedChat(account: ChannelAccount, chatId: string, handle: string, group: boolean): boolean {
  const { allowGroups, allowlist } = account.config
  if (account.kind === 'whatsapp') {
    return !group && whatsappPhone(handle) === handle && chatId === whatsappJid(handle) && allowlist.includes(handle)
  }
  if (group) {
    if (account.kind === 'imessage' && !/^iMessage;\+;.+/.test(chatId)) return false
    return allowGroups === true && allowlist.includes(chatId)
  }
  if (account.kind === 'imessage' && (!/^iMessage;-;/.test(chatId) || !handlesMatch(chatId, handle))) return false
  return isHandleAllowlisted(handle, allowlist)
}

function allowedTarget(account: ChannelAccount, target: ResolvedChannelTarget, requested: string): boolean {
  return allowedChat(account, target.chatGuid, target.handle, target.isGroup)
    && (target.isGroup ? requested === target.chatGuid : handlesMatch(requested, target.handle))
}

function attachmentMetadata(attachments: ChannelAttachmentMeta[]): ChannelAttachmentMeta[] {
  // Attachment IDs and filenames may contain local file paths. No tool can fetch them in this phase.
  return attachments.slice(0, 20).map(({ mimeType, sizeBytes }) => ({
    ...(mimeType && /^[\w.+-]+\/[\w.+-]+$/.test(mimeType) ? { mimeType } : {}),
    ...(typeof sizeBytes === 'number' && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? { sizeBytes } : {}),
  }))
}

function chatMetadata(chat: ChannelChat): ChannelChat {
  return {
    chatId: chat.chatId, handle: chat.handle, displayName: sanitizeChannelText(chat.displayName, 160),
    isGroup: chat.isGroup, lastMessageAt: chat.lastMessageAt, ...(chat.service ? { service: chat.service } : {}),
  }
}

export type ChannelAdapterFactory = (account: ChannelAccount) => ChannelAdapter | null

export type ChannelManager = {
  startAll(): Promise<void>
  stopAll(): Promise<void>
  ensureAdapter(channelId: string): Promise<ChannelHealth | null>
  removeAdapter(channelId: string): Promise<void>
  logout(channelId: string): Promise<void>
  pairingQr(channelId: string): string | null
  testChannel(channelId: string): Promise<ChannelHealth | null>
  snapshot(): ChannelsSnapshot
  getHealth(channelId: string): ChannelHealth | undefined
  onInbound(handler: (msg: InboundMessage) => void): () => void
  /** Lists ONLY allowlisted chats (sanitized previews) for LLM tools. */
  listAllowlistedChats(channelId: string, opts: ReadOptions): Promise<ChannelChat[]>
  /** Operator-only chat list for the allowlist picker UI — NEVER returns message bodies or previews. */
  discoverChatsForOperator(channelId: string, opts?: { limit?: number }): Promise<ChannelChat[]>
  /** Reads recent messages from an allowlisted chat with OTP/security-link redaction. */
  readAllowlistedMessages(
    channelId: string,
    chatIdOrHandle: string,
    opts: ReadOptions,
  ): Promise<{ chat: ResolvedChannelTarget; messages: ChannelMessage[] }>
  /** Validates recipient against allowlist & resolves verified target before freezing an approval. */
  prepareSend(
    channelId: string,
    input: Draft,
  ): Promise<
    | { ok: true; account: ChannelAccount; target: ResolvedChannelTarget; text: string }
    | { ok: false; error: string }
  >
  /** Executes a frozen approval with re-verified allowlist and timeout -> uncertain semantics. */
  executeSend(frozen: FrozenChannelExecution, botId: string): Promise<SendMessageResult>
}

export function createChannelManager(opts: {
  db: Db
  hub?: Hub
  createAdapter: ChannelAdapterFactory
  whatsappAvailable?: boolean
  platform?: string
  now?: () => number
  sendTimeoutMs?: number
}): ChannelManager {
  const { db, hub, createAdapter } = opts
  const now = opts.now ?? (() => Date.now())
  const platform = opts.platform ?? process.platform
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS

  const adapters = new Map<string, AdapterEntry>()
  const closing = new Map<string, Promise<void>>()
  const healthCache = new Map<string, ChannelHealth>()
  const inboundListeners = new Set<(msg: InboundMessage) => void>()
  let stopped = false
  let generation = 0
  let nextPruneAt = 0

  function pruneDedup(): void {
    const at = now()
    if (at < nextPruneAt) return
    nextPruneAt = at + 60 * 60_000
    try { pruneChannelDedup(db, at) } catch { /* Retry at the next maintenance interval. */ }
  }

  function handleAdapterMessage(raw: InboundMessage): void {
    const account = getChannelAccount(db, raw.channelId)
    if (!account || account.kind !== raw.kind || !raw.externalId || !raw.senderId) return
    if (!connectedAccount(account)) return
    // A contact's grant never includes groups they happen to participate in.
    if (!allowedChat(account, raw.chatId, raw.isFromMe ? contact(account, raw.chatId) : raw.senderId, raw.isGroup)) return
    pruneDedup()
    if (!markChannelMessageSeen(db, raw.channelId, raw.externalId, now()) || raw.isFromMe) return

    const sanitized: InboundMessage = {
      channelId: raw.channelId, kind: raw.kind, chatId: raw.chatId, senderId: raw.senderId,
      isFromMe: false, isGroup: raw.isGroup, timestamp: raw.timestamp, externalId: raw.externalId,
      ...(raw.chatName ? { chatName: sanitizeChannelText(raw.chatName, 160) } : {}),
      text: sanitizeChannelText(raw.text), attachments: attachmentMetadata(raw.attachments),
    }
    for (const listener of inboundListeners) {
      try {
        listener(sanitized)
      } catch {
        console.warn('[channels] inbound listener failed')
      }
    }
  }

  function getOrBuildAdapter(account: ChannelAccount): AdapterEntry | null {
    const existing = adapters.get(account.id)
    if (existing) return existing
    const adapter = createAdapter(account)
    if (!adapter || adapter.channelId !== account.id || adapter.kind !== account.kind || adapter.driver !== account.driver) return null
    const entry: AdapterEntry = { adapter, unsubscribe: () => {} }
    const offMessages = adapter.onMessage((raw) => {
      if (stopped || !db.open || raw.channelId !== account.id || adapters.get(account.id) !== entry) return
      handleAdapterMessage(raw)
    })
    const offHealth = adapter.onHealthChange?.((health) => {
      if (stopped || !db.open || adapters.get(account.id) !== entry || !getChannelAccount(db, account.id)) return
      applyHealth(account.id, health)
    })
    entry.unsubscribe = () => { offMessages(); offHealth?.() }
    adapters.set(account.id, entry)
    return entry
  }

  function applyHealth(channelId: string, health: ChannelHealth, broadcast = true): ChannelHealth {
    if (adapters.get(channelId)?.adapter.kind === 'whatsapp') {
      if (health.status === 'pairing') bindWhatsappAccount(db, channelId, null, now())
      if (health.status === 'connected') {
        if (!health.ok || !health.phone || whatsappPhone(health.phone) !== health.phone) {
          health = { ok: false, status: 'error', detail: 'Cannot verify the linked account.', platformSupported: true }
        } else {
          bindWhatsappAccount(db, channelId, health.phone, now())
        }
      }
    }
    healthCache.set(channelId, health)
    const errText = health.ok ? null : (health.detail ?? null)
    markChannelStatus(db, channelId, health.status, errText, now())
    if (broadcast) {
      hub?.broadcast({ type: 'channel_status_changed', channelId })
      if (health.status === 'pairing') hub?.broadcast({ type: 'channel_qr_updated', channelId })
    }
    return health
  }

  function getHealth(channelId: string): ChannelHealth | undefined {
    const cached = healthCache.get(channelId)
    // Polls and sends can detect revoked OS permissions between explicit connection checks.
    return cached?.ok ? adapters.get(channelId)?.adapter.status() ?? cached : cached
  }

  async function checkAdapter(channelId: string, probe: boolean): Promise<ChannelHealth | null> {
    if (stopped || !db.open || closing.has(channelId)) return null
    const account = getChannelAccount(db, channelId)
    if (!account) return null
    const entry = getOrBuildAdapter(account)
    if (!entry) {
      return applyHealth(channelId, {
        ok: false,
        status: 'error',
        detail: `Channel driver "${account.driver}" is not available on ${platform}.`,
        platformSupported: false,
      })
    }
    if (entry.pending) {
      if (!probe || entry.probing) return entry.pending
      await entry.pending
      if (adapters.get(channelId) !== entry) return null
      return checkAdapter(channelId, true)
    }
    const current = () => !stopped && db.open && adapters.get(channelId) === entry && !!getChannelAccount(db, channelId)
    entry.probing = probe
    entry.pending = (async () => {
      try {
        if (probe && account.kind !== 'whatsapp') {
          const health = await entry.adapter.healthCheck({ probeAutomation: true })
          if (!current()) return null
          if (!health.ok) return applyHealth(channelId, health)
        }
        const health = account.kind === 'whatsapp'
          ? await entry.adapter.connect({ pair: probe })
          : await entry.adapter.connect()
        return current() ? applyHealth(channelId, health) : null
      } catch {
        return current() ? applyHealth(channelId, {
          ok: false, status: 'error', detail: 'Channel connection failed.', platformSupported: true,
        }) : null
      }
    })().finally(() => { entry.pending = undefined })
    return entry.pending
  }

  function removeAdapter(channelId: string, logout = false): Promise<void> {
    const pending = closing.get(channelId)
    if (pending) return logout ? Promise.reject(new Error('Channel is closing.')) : pending
    const account = logout ? getChannelAccount(db, channelId) : null
    if (account?.kind === 'whatsapp') {
      bindWhatsappAccount(db, channelId, null, now())
      markChannelStatus(db, channelId, 'disconnected', null, now())
      hub?.broadcast({ type: 'channel_status_changed', channelId })
    }
    const entry = account ? getOrBuildAdapter(account) : adapters.get(channelId)
    if (logout && !entry?.adapter.logout) return Promise.reject(new Error('Cannot erase the linked device.'))
    healthCache.delete(channelId)
    if (!entry) return Promise.resolve()
    adapters.delete(channelId)
    entry.unsubscribe()
    // A late connect may start watchers. Wait for it, then tear them down exactly once.
    const close = (async () => {
      await entry.pending
      if (logout) await entry.adapter.logout!()
      else await entry.adapter.disconnect()
    })().catch(() => {
      if (logout) throw new Error('Could not clear linked device credentials.')
    }).finally(() => { closing.delete(channelId) })
    closing.set(channelId, close)
    return close
  }

  async function startAll(): Promise<void> {
    stopped = false
    const current = ++generation
    if (closing.size) await Promise.all(closing.values())
    if (generation !== current || !db.open) return
    pruneDedup()
    const accounts = listChannelAccounts(db)
    for (const acc of accounts) {
      if (generation !== current) return
      await checkAdapter(acc.id, false)
    }
  }

  async function stopAll(): Promise<void> {
    stopped = true
    generation++
    await Promise.allSettled([...closing.values(), ...[...adapters.keys()].map((id) => removeAdapter(id))])
  }

  function toView(account: ChannelAccount): ChannelAccountView {
    const cached = getHealth(account.id)
    const platformSupported =
      cached?.platformSupported ?? (account.driver === 'macos_local' ? platform === 'darwin' : true)
    return {
      id: account.id,
      kind: account.kind,
      driver: account.driver,
      label: account.label,
      status: cached?.status ?? account.status,
      allowlist: account.config.allowlist,
      allowGroups: account.config.allowGroups === true,
      lastError: cached ? cached.detail ?? null : account.lastError,
      ...(cached?.permissions ? { permissions: cached.permissions } : {}),
      ...(cached?.phone && cached.ok ? { phone: cached.phone } : {}),
      platformSupported,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function snapshot(): ChannelsSnapshot {
    const channels = listChannelAccounts(db).map(toView)
    const botGrants = listAllBotChannelGrants(db)
    return { platform, channels, botGrants, whatsappAvailable: opts.whatsappAvailable === true }
  }

  function requireAdapter(channelId: string, previous?: AdapterEntry): { account: ChannelAccount; entry: AdapterEntry } {
    const entry = adapters.get(channelId)
    const account = db.open && !stopped ? getChannelAccount(db, channelId) : null
    if (!account || !entry || (previous && entry !== previous)) throw new Error('Channel is no longer available.')
    return { account, entry }
  }

  function connectedAccount(account: ChannelAccount, original = account): boolean {
    if (account.kind !== 'whatsapp') return true
    const live = getHealth(account.id)
    const linked = account.cursor.whatsapp
    return !!live?.ok && live.status === 'connected' && !!linked && linked.phone === live.phone
      && linked.binding === original.cursor.whatsapp?.binding
  }

  function authorized(channelId: string, botId: string, permission: 'read' | 'send', previous?: AdapterEntry) {
    const live = requireAdapter(channelId, previous)
    const grant = botId ? getBotChannelGrant(db, botId, channelId) : null
    if (live.account.status !== 'connected' || !getHealth(channelId)?.ok
      || !connectedAccount(live.account)
      || !grant?.canRead || (permission === 'send' && !grant.canSend)) {
      throw new Error('Channel disconnected or teammate access revoked.')
    }
    return live
  }

  async function listAllowlistedChats(channelId: string, { limit = 50, botId }: ReadOptions): Promise<ChannelChat[]> {
    const { account, entry } = authorized(channelId, botId, 'read')
    if (account.config.allowlist.length === 0) return []
    const count = Math.min(50, Math.max(1, Math.floor(limit)))
    const rawChats = await entry.adapter.listChats({
      limit: count * 3,
      includeGroups: account.config.allowGroups === true,
    })
    const { account: current } = authorized(channelId, botId, 'read', entry)
    if (!connectedAccount(current, account)) return []
    const allowed: ChannelChat[] = []
    for (const chat of rawChats) {
      if (!allowedChat(current, chat.chatId, chat.handle, chat.isGroup)) continue
      allowed.push({
        ...chatMetadata(chat),
        ...(chat.lastMessagePreview ? { lastMessagePreview: sanitizeChannelText(chat.lastMessagePreview, 240) } : {}),
      })
      if (allowed.length >= count) break
    }
    return allowed
  }

  async function discoverChatsForOperator(channelId: string, callOpts?: { limit?: number }): Promise<ChannelChat[]> {
    const { account, entry } = requireAdapter(channelId)
    if (!connectedAccount(account)) throw new Error('Channel disconnected.')
    const limit = Math.min(100, Math.max(1, callOpts?.limit ?? 40))
    const rawChats = await entry.adapter.listChats({
      limit,
      includeGroups: account.config.allowGroups === true,
    })
    const { account: current } = requireAdapter(channelId, entry)
    if (!connectedAccount(current, account)) return []
    return rawChats
      .filter((chat) => !chat.isGroup || current.config.allowGroups === true)
      .slice(0, limit)
      .map(chatMetadata)
  }

  async function readAllowlistedMessages(
    channelId: string,
    chatIdOrHandle: string,
    { botId, limit = 20 }: ReadOptions,
  ): Promise<{ chat: ResolvedChannelTarget; messages: ChannelMessage[] }> {
    const { account, entry } = authorized(channelId, botId, 'read')
    chatIdOrHandle = contact(account, chatIdOrHandle)
    // Reject unknown contacts before looking them up: tools cannot probe the private address book.
    if (!isHandleAllowlisted(chatIdOrHandle, account.config.allowlist)) {
      throw new Error('Chat is not in the channel allowlist.')
    }
    const target = await entry.adapter.resolveVerifiedTarget(chatIdOrHandle, {
      allowGroups: account.config.allowGroups === true,
    })
    const current = authorized(channelId, botId, 'read', entry).account
    if (!target || !connectedAccount(current, account) || !allowedTarget(current, target, chatIdOrHandle)) {
      throw new Error('No verified chat in the channel allowlist.')
    }
    const count = Math.min(100, Math.max(1, Math.floor(limit)))
    const rawMessages = await entry.adapter.readMessages(target.chatGuid, { limit: count })
    const latest = authorized(channelId, botId, 'read', entry).account
    if (!connectedAccount(latest, account) || !allowedTarget(latest, target, chatIdOrHandle)) {
      throw new Error('Chat is no longer in the channel allowlist.')
    }
    const messages = rawMessages
      .filter((m) => m.chatId === target.chatGuid && (m.isFromMe || target.isGroup || handlesMatch(m.senderId, target.handle)))
      .slice(-count)
      .map((m) => ({
        externalId: m.externalId, chatId: m.chatId, senderId: m.senderId, isFromMe: m.isFromMe, timestamp: m.timestamp,
        text: sanitizeChannelText(m.text), attachments: attachmentMetadata(m.attachments),
      }))
    return {
      chat: {
        chatGuid: target.chatGuid, handle: target.handle, displayName: sanitizeChannelText(target.displayName, 160),
        isGroup: target.isGroup, ...(target.service ? { service: target.service } : {}),
      },
      messages,
    }
  }

  async function prepareSend(channelId: string, input: Draft): Promise<
    | { ok: true; account: ChannelAccount; target: ResolvedChannelTarget; text: string }
    | { ok: false; error: string }
  > {
    const text = input.text.trim()
    if (!validText(text)) return { ok: false, error: `Message must contain 1–${MAX_SEND_TEXT_CHARS} valid characters.` }
    try {
      const { account, entry } = authorized(channelId, input.botId, 'send')
      const to = contact(account, input.to.trim())
      if (input.replyToId !== undefined) {
        return { ok: false, error: 'This channel does not support replying to a specific message.' }
      }
      if (!isHandleAllowlisted(to, account.config.allowlist)) {
        return { ok: false, error: 'Recipient is not in the channel allowlist.' }
      }
      const target = await entry.adapter.resolveVerifiedTarget(to, { allowGroups: false })
      const { account: live } = authorized(channelId, input.botId, 'send', entry)
      if (!target || target.isGroup || account.cursor.whatsapp?.binding !== live.cursor.whatsapp?.binding
        || !allowedTarget(live, target, to)) {
        return { ok: false, error: 'Recipient is not a verified allowlisted 1:1 chat.' }
      }
      return { ok: true, account: live, target: { ...target, displayName: sanitizeChannelText(target.displayName, 160) }, text }
    } catch {
      return { ok: false, error: 'Could not verify messaging permissions and recipient.' }
    }
  }

  async function executeSend(frozen: FrozenChannelExecution, botId: string): Promise<SendMessageResult> {
    if (!isFrozenChannelExecution(frozen)) return { status: 'failed', error: 'Invalid frozen messaging approval.' }
    const { channelId, channelKind, to, chatGuid, text, operationId, replyToId } = frozen
    let timer: ReturnType<typeof setTimeout> | undefined
    let dispatched = false
    const uncertain = {
      status: 'uncertain' as const,
      detail: 'Delivery could not be confirmed. Check the messaging app before retrying.',
    }
    try {
      const { account, entry } = authorized(channelId, botId, 'send')
      if (channelKind !== account.kind || !isHandleAllowlisted(to, account.config.allowlist)) {
        return { status: 'failed', error: 'Recipient or channel is no longer authorized.' }
      }
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), sendTimeoutMs)
      })
      const target = await Promise.race([entry.adapter.resolveVerifiedTarget(to, { allowGroups: false }), timeout])
      const { account: live } = authorized(channelId, botId, 'send', entry)
      if (!target || target.isGroup || target.chatGuid !== chatGuid || !allowedTarget(live, target, to)
        || live.cursor.whatsapp?.binding !== frozen.accountBinding) {
        return { status: 'failed', error: 'The approved recipient could not be re-verified.' }
      }
      pruneDedup()
      if (!markChannelMessageSeen(db, channelId, `operation:${operationId}`, now())) {
        return { status: 'failed', error: 'This messaging approval has already been attempted.' }
      }
      dispatched = true
      const send = entry.adapter.sendMessage({ to, text, chatGuid, ...(replyToId ? { replyToId } : {}) })
      const result = await Promise.race([send, timeout])
      if (!result) return uncertain
      if (result.status === 'succeeded' && result.externalId && db.open && adapters.get(channelId) === entry) {
        markChannelMessageSeen(db, channelId, result.externalId, now())
      }
      return result
    } catch {
      // Driver exceptions may include the complete command line (including message contents).
      return dispatched ? uncertain : { status: 'failed', error: 'Could not verify messaging permissions and recipient.' }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    startAll,
    stopAll,
    ensureAdapter: (id) => checkAdapter(id, false),
    removeAdapter,
    logout: (id) => removeAdapter(id, true),
    pairingQr: (id) => getHealth(id)?.status === 'pairing' ? adapters.get(id)?.adapter.getPairingQr?.() ?? null : null,
    testChannel: (id) => checkAdapter(id, true),
    snapshot,
    getHealth,
    onInbound: (handler) => {
      inboundListeners.add(handler)
      return () => inboundListeners.delete(handler)
    },
    listAllowlistedChats,
    discoverChatsForOperator,
    readAllowlistedMessages,
    prepareSend,
    executeSend,
  }
}
