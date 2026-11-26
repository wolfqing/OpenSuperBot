import type { Db } from '../db.js'
import type { Hub } from '../hub.js'
import { sanitizeChannelText } from './sanitize.js'
import {
  getChannelAccount,
  isHandleAllowlisted,
  listAllBotChannelGrants,
  listChannelAccounts,
  markChannelMessageSeen,
  markChannelStatus,
  pruneChannelDedup,
} from './store.js'
import type {
  ChannelAccount,
  ChannelAccountView,
  ChannelAdapter,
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
const MAX_SEND_TEXT_CHARS = 8_000

export type ChannelAdapterFactory = (account: ChannelAccount) => ChannelAdapter | null

export type ChannelManager = {
  startAll(): Promise<void>
  stopAll(): Promise<void>
  ensureAdapter(channelId: string): Promise<ChannelHealth | null>
  removeAdapter(channelId: string): Promise<void>
  testChannel(channelId: string): Promise<ChannelHealth | null>
  snapshot(): ChannelsSnapshot
  getHealth(channelId: string): ChannelHealth | undefined
  onInbound(handler: (msg: InboundMessage) => void): () => void
  /** Lists ONLY allowlisted chats (sanitized previews) for LLM tools. */
  listAllowlistedChats(channelId: string, opts?: { limit?: number }): Promise<ChannelChat[]>
  /** Operator-only chat list for the allowlist picker UI — NEVER returns message bodies or previews. */
  discoverChatsForOperator(channelId: string, opts?: { limit?: number }): Promise<ChannelChat[]>
  /** Reads recent messages from an allowlisted chat with OTP/security-link redaction. */
  readAllowlistedMessages(
    channelId: string,
    chatIdOrHandle: string,
    opts?: { limit?: number },
  ): Promise<{ chat: ResolvedChannelTarget; messages: ChannelMessage[] }>
  /** Validates recipient against allowlist & resolves verified target before freezing an approval. */
  prepareSend(
    channelId: string,
    input: { to: string; text: string; replyToId?: string },
  ): Promise<
    | { ok: true; account: ChannelAccount; target: ResolvedChannelTarget; text: string }
    | { ok: false; error: string }
  >
  /** Executes a frozen approval with re-verified allowlist and timeout -> uncertain semantics. */
  executeSend(frozen: FrozenChannelExecution): Promise<SendMessageResult>
}

export function createChannelManager(opts: {
  db: Db
  hub?: Hub
  createAdapter: ChannelAdapterFactory
  platform?: string
  now?: () => number
  sendTimeoutMs?: number
}): ChannelManager {
  const { db, hub, createAdapter } = opts
  const now = opts.now ?? (() => Date.now())
  const platform = opts.platform ?? process.platform
  const sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS

  const adapters = new Map<string, { adapter: ChannelAdapter; unsubscribe: () => void }>()
  const healthCache = new Map<string, ChannelHealth>()
  const inboundListeners = new Set<(msg: InboundMessage) => void>()

  function handleAdapterMessage(raw: InboundMessage): void {
    const account = getChannelAccount(db, raw.channelId)
    if (!account) return

    // Always suppress self-echoes to prevent bot-to-self feedback loops.
    if (raw.isFromMe) {
      if (raw.externalId) markChannelMessageSeen(db, raw.channelId, raw.externalId, now())
      return
    }

    // Deduplicate replays across sleep/wake or fs.watch + poll overlap.
    if (!raw.externalId || !markChannelMessageSeen(db, raw.channelId, raw.externalId, now())) {
      return
    }

    // Enforce group policy & contact allowlist before any listener/model sees the message.
    if (raw.isGroup && !account.config.allowGroups) return
    const allowed =
      isHandleAllowlisted(raw.senderId, account.config.allowlist) ||
      isHandleAllowlisted(raw.chatId, account.config.allowlist)
    if (!allowed) return

    const sanitized: InboundMessage = {
      ...raw,
      text: sanitizeChannelText(raw.text),
    }
    for (const listener of inboundListeners) {
      try {
        listener(sanitized)
      } catch (err) {
        console.warn('[channels] inbound listener error:', err)
      }
    }
  }

  function getOrBuildAdapter(account: ChannelAccount): ChannelAdapter | null {
    const existing = adapters.get(account.id)
    if (existing) return existing.adapter
    const adapter = createAdapter(account)
    if (!adapter) return null
    const unsubscribe = adapter.onMessage(handleAdapterMessage)
    adapters.set(account.id, { adapter, unsubscribe })
    return adapter
  }

  function applyHealth(channelId: string, health: ChannelHealth, broadcast = true): ChannelHealth {
    healthCache.set(channelId, health)
    const errText = health.ok ? null : (health.detail ?? null)
    markChannelStatus(db, channelId, health.status, errText, now())
    if (broadcast) {
      hub?.broadcast({ type: 'channel_status_changed', channelId })
    }
    return health
  }

  async function ensureAdapter(channelId: string): Promise<ChannelHealth | null> {
    const account = getChannelAccount(db, channelId)
    if (!account) return null
    const adapter = getOrBuildAdapter(account)
    if (!adapter) {
      return applyHealth(channelId, {
        ok: false,
        status: 'error',
        detail: `Channel driver "${account.driver}" is not available on ${platform}.`,
        platformSupported: false,
      })
    }
    try {
      const health = await adapter.connect()
      return applyHealth(channelId, health)
    } catch (err) {
      return applyHealth(channelId, {
        ok: false,
        status: 'error',
        detail: err instanceof Error ? err.message : String(err),
        platformSupported: true,
      })
    }
  }

  async function removeAdapter(channelId: string): Promise<void> {
    const entry = adapters.get(channelId)
    if (entry) {
      entry.unsubscribe()
      adapters.delete(channelId)
      try {
        await entry.adapter.disconnect()
      } catch {
        // Ignore disconnect errors during teardown
      }
    }
    healthCache.delete(channelId)
  }

  async function startAll(): Promise<void> {
    try {
      pruneChannelDedup(db, now())
    } catch {
      // Non-fatal
    }
    const accounts = listChannelAccounts(db)
    for (const acc of accounts) {
      await ensureAdapter(acc.id)
    }
  }

  async function stopAll(): Promise<void> {
    const ids = [...adapters.keys()]
    await Promise.all(ids.map((id) => removeAdapter(id)))
  }

  async function testChannel(channelId: string): Promise<ChannelHealth | null> {
    const account = getChannelAccount(db, channelId)
    if (!account) return null
    const adapter = getOrBuildAdapter(account)
    if (!adapter) {
      return applyHealth(channelId, {
        ok: false,
        status: 'error',
        detail: `Channel driver "${account.driver}" is not available on ${platform}.`,
        platformSupported: false,
      })
    }
    try {
      const health = await adapter.healthCheck({ probeAutomation: true })
      applyHealth(channelId, health)
      if (health.ok) {
        // Ensure watcher is active once permissions are verified
        await adapter.connect().catch(() => {})
      }
      return health
    } catch (err) {
      return applyHealth(channelId, {
        ok: false,
        status: 'error',
        detail: err instanceof Error ? err.message : String(err),
        platformSupported: true,
      })
    }
  }

  function toView(account: ChannelAccount): ChannelAccountView {
    const cached = healthCache.get(account.id)
    const platformSupported =
      cached?.platformSupported ?? (account.driver === 'macos_local' ? platform === 'darwin' : true)
    return {
      id: account.id,
      kind: account.kind,
      driver: account.driver,
      label: account.label,
      status: account.status,
      allowlist: account.config.allowlist,
      allowGroups: account.config.allowGroups === true,
      lastError: account.lastError,
      ...(cached?.permissions ? { permissions: cached.permissions } : {}),
      platformSupported,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }
  }

  function snapshot(): ChannelsSnapshot {
    const channels = listChannelAccounts(db).map(toView)
    const botGrants = listAllBotChannelGrants(db)
    return { platform, channels, botGrants }
  }

  async function requireAdapter(channelId: string): Promise<{ account: ChannelAccount; adapter: ChannelAdapter }> {
    const account = getChannelAccount(db, channelId)
    if (!account) throw new Error(`Channel "${channelId}" was not found.`)
    const adapter = getOrBuildAdapter(account)
    if (!adapter) {
      throw new Error(`Channel driver "${account.driver}" is not supported on ${platform}.`)
    }
    return { account, adapter }
  }

  async function listAllowlistedChats(channelId: string, callOpts?: { limit?: number }): Promise<ChannelChat[]> {
    const { account, adapter } = await requireAdapter(channelId)
    if (account.config.allowlist.length === 0) return []
    const rawChats = await adapter.listChats({
      limit: Math.min(200, Math.max(1, callOpts?.limit ?? 50) * 3),
      includeGroups: account.config.allowGroups === true,
    })
    const allowed: ChannelChat[] = []
    for (const chat of rawChats) {
      if (chat.isGroup && !account.config.allowGroups) continue
      const match =
        isHandleAllowlisted(chat.handle, account.config.allowlist) ||
        isHandleAllowlisted(chat.chatId, account.config.allowlist)
      if (!match) continue
      allowed.push({
        ...chat,
        ...(chat.lastMessagePreview ? { lastMessagePreview: sanitizeChannelText(chat.lastMessagePreview, 240) } : {}),
      })
      if (allowed.length >= (callOpts?.limit ?? 50)) break
    }
    return allowed
  }

  async function discoverChatsForOperator(channelId: string, callOpts?: { limit?: number }): Promise<ChannelChat[]> {
    const { account, adapter } = await requireAdapter(channelId)
    const rawChats = await adapter.listChats({
      limit: Math.min(100, Math.max(1, callOpts?.limit ?? 40)),
      includeGroups: account.config.allowGroups === true,
    })
    return rawChats
      .filter((chat) => !chat.isGroup || account.config.allowGroups === true)
      .map(({ lastMessagePreview: _omit, ...meta }) => meta)
  }

  async function readAllowlistedMessages(
    channelId: string,
    chatIdOrHandle: string,
    callOpts?: { limit?: number },
  ): Promise<{ chat: ResolvedChannelTarget; messages: ChannelMessage[] }> {
    const { account, adapter } = await requireAdapter(channelId)
    if (account.config.allowlist.length === 0) {
      throw new Error('This channel has an empty allowlist. Ask your operator to allowlist contacts in Connectors → Channels first.')
    }
    const target = await adapter.resolveVerifiedTarget(chatIdOrHandle, {
      allowGroups: account.config.allowGroups === true,
    })
    if (!target) {
      throw new Error(`Chat "${chatIdOrHandle}" was not found on channel "${account.label}".`)
    }
    if (target.isGroup && !account.config.allowGroups) {
      throw new Error('Group chats are disabled for this channel.')
    }
    const allowed =
      isHandleAllowlisted(target.handle, account.config.allowlist) ||
      isHandleAllowlisted(target.chatGuid, account.config.allowlist)
    if (!allowed) {
      throw new Error(`Contact "${target.handle}" is not in the channel allowlist.`)
    }
    const limit = Math.min(100, Math.max(1, callOpts?.limit ?? 20))
    const rawMessages = await adapter.readMessages(target.chatGuid, { limit })
    const messages: ChannelMessage[] = rawMessages.map((m) => ({
      ...m,
      text: sanitizeChannelText(m.text),
    }))
    return { chat: target, messages }
  }

  async function prepareSend(
    channelId: string,
    input: { to: string; text: string; replyToId?: string },
  ): Promise<
    | { ok: true; account: ChannelAccount; target: ResolvedChannelTarget; text: string }
    | { ok: false; error: string }
  > {
    const to = input.to.trim()
    const text = input.text.trim()
    if (!to) return { ok: false, error: 'Recipient "to" is required.' }
    if (!text) return { ok: false, error: 'Message "text" cannot be empty.' }
    if (text.length > MAX_SEND_TEXT_CHARS) {
      return { ok: false, error: `Message text exceeds ${MAX_SEND_TEXT_CHARS} characters.` }
    }

    let account: ChannelAccount
    let adapter: ChannelAdapter
    try {
      const resolved = await requireAdapter(channelId)
      account = resolved.account
      adapter = resolved.adapter
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    if (account.config.allowlist.length === 0) {
      return {
        ok: false,
        error: 'This channel has an empty allowlist. Ask your operator to allowlist recipients in Connectors → Channels.',
      }
    }

    const target = await adapter.resolveVerifiedTarget(to, {
      allowGroups: account.config.allowGroups === true,
    })
    if (!target) {
      return {
        ok: false,
        error: `Recipient "${to}" is not a verified existing 1:1 chat on "${account.label}".`,
      }
    }
    if (target.isGroup && !account.config.allowGroups) {
      return { ok: false, error: 'Sending to group chats is disabled on this channel.' }
    }
    const allowed =
      isHandleAllowlisted(target.handle, account.config.allowlist) ||
      isHandleAllowlisted(target.chatGuid, account.config.allowlist)
    if (!allowed) {
      return {
        ok: false,
        error: `Recipient "${target.handle}" is not in the allowlist for "${account.label}".`,
      }
    }
    return { ok: true, account, target, text }
  }

  async function executeSend(frozen: FrozenChannelExecution): Promise<SendMessageResult> {
    const account = getChannelAccount(db, frozen.channelId)
    if (!account) {
      return { status: 'failed', error: 'Channel was removed before approval.' }
    }
    if (
      !isHandleAllowlisted(frozen.to, account.config.allowlist) &&
      !(frozen.chatGuid && isHandleAllowlisted(frozen.chatGuid, account.config.allowlist))
    ) {
      return {
        status: 'failed',
        error: `Recipient "${frozen.to}" is no longer in the allowlist for "${account.label}".`,
      }
    }
    const adapter = getOrBuildAdapter(account)
    if (!adapter) {
      return { status: 'failed', error: `Channel driver "${account.driver}" is unavailable on ${platform}.` }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const timeoutPromise = new Promise<SendMessageResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            status: 'uncertain',
            detail: `Sending timed out after ${Math.round(sendTimeoutMs / 1000)}s — check Messages before retrying.`,
          })
        }, sendTimeoutMs)
      })
      const sendPromise = adapter
        .sendMessage({
          to: frozen.to,
          text: frozen.text,
          ...(frozen.chatGuid ? { chatGuid: frozen.chatGuid } : {}),
          ...(frozen.replyToId ? { replyToId: frozen.replyToId } : {}),
        })
        .catch((err): SendMessageResult => ({
          status: 'uncertain',
          detail: err instanceof Error ? err.message : String(err),
        }))
      return await Promise.race([sendPromise, timeoutPromise])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    startAll,
    stopAll,
    ensureAdapter,
    removeAdapter,
    testChannel,
    snapshot,
    getHealth: (channelId) => healthCache.get(channelId),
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
