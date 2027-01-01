import type { BaileysEventMap, UserFacingSocketConfig, WASocket } from '@whiskeysockets/baileys'
import type { Db } from '../db.js'
import { bindWhatsappAccount, getChannelAccount } from './store.js'
import { MAX_SEND_TEXT_CHARS, type ChannelAdapter, type ChannelHealth, type InboundMessage, type SendMessageResult } from './types.js'
import { clearWhatsAppAuth, openWhatsAppAuth, type WhatsAppAuthSession } from './whatsapp-auth.js'
import { createWhatsappInbox, devicePhone, directJid, MAX_CHATS, MAX_MESSAGES, validMessageId } from './whatsapp-messages.js'

const SEND_INTERVAL_MS = 3_000
const MAX_RECONNECT_MS = 60_000
const silent: NonNullable<UserFacingSocketConfig['logger']> = {
  level: 'silent',
  child: () => silent,
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
}

export type WhatsappSocket = Pick<WASocket, 'user' | 'logout' | 'end' | 'sendMessage'> & {
  ev: Pick<WASocket['ev'], 'on' | 'off'>
}

type Options = {
  db: Db
  dataDir: string
  channelId: string
  now?: () => number
  openAuth?: typeof openWhatsAppAuth
  clearAuth?: typeof clearWhatsAppAuth
  makeSocket?: (config: UserFacingSocketConfig) => Promise<WhatsappSocket> | WhatsappSocket
}

async function makeSocket(config: UserFacingSocketConfig): Promise<WhatsappSocket> {
  const { makeWASocket } = await import('@whiskeysockets/baileys')
  return makeWASocket(config)
}

export function createWhatsappAdapter(options: Options): ChannelAdapter {
  const { db, dataDir, channelId } = options
  const now = options.now ?? Date.now
  const messages = new Set<(m: InboundMessage) => void>()
  const changes = new Set<(health: ChannelHealth) => void>()
  let health: ChannelHealth = { ok: false, status: 'disconnected', platformSupported: true }
  let auth: WhatsAppAuthSession | undefined
  let socket: WhatsappSocket | undefined
  let inbox: ReturnType<typeof createWhatsappInbox> | undefined
  let phone: string | undefined
  let generation = 0
  let pending: Promise<ChannelHealth> | undefined
  let closing: Promise<void> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let qrTimer: ReturnType<typeof setTimeout> | undefined
  let qr: string | null = null
  let retries = 0
  let sendAfter = 0
  let sending = false
  let restricted = false
  const subscriptions: (() => void)[] = []

  function publish(status: ChannelHealth['status'], detail?: string) {
    health = {
      platformSupported: true, ok: status === 'connected', status,
      ...(status === 'connected' && phone ? { phone } : {}),
      ...(detail ? { detail } : {}),
    }
    for (const notify of changes) {
      try { notify({ ...health }) } catch { /* A closed subscriber must not interrupt teardown. */ }
    }
    return health
  }

  function clearQr() {
    clearTimeout(qrTimer)
    qr = null
  }

  function detach() {
    clearQr()
    clearTimeout(retry)
    retry = undefined
    for (const off of subscriptions.splice(0)) off()
    const old = socket
    socket = undefined
    return old
  }

  async function stop(wipe: boolean, unlink: boolean, problem?: string): Promise<void> {
    if (closing) {
      await closing
      if (wipe) await (options.clearAuth ?? clearWhatsAppAuth)(dataDir, channelId)
      return
    }
    generation++
    const old = detach()
    const session = auth
    auth = undefined
    phone = undefined
    inbox = undefined
    retries = 0
    restricted = false
    if (wipe && db.open) bindWhatsappAccount(db, channelId, null, now())
    publish(problem ? 'error' : 'disconnected', problem)
    closing = (async () => {
      if (unlink && old?.user) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([old.logout(), new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000) })])
        } catch { /* Remote unlink is best effort. Always remove the local keys. */ }
        finally { clearTimeout(timer) }
      }
      if (old) await old.end(undefined).catch(() => {})
      if (!wipe) await session?.close()
      else if (session) await session.clear()
      else await (options.clearAuth ?? clearWhatsAppAuth)(dataDir, channelId)
    })().finally(() => { closing = undefined })
    await closing
  }

  function fail(detail: string, wipe = false) {
    void stop(wipe, false, detail).catch(() => publish('error', 'Could not close the WhatsApp session safely.'))
  }

  function account() {
    const current = db.open ? getChannelAccount(db, channelId) : null
    if (current?.kind !== 'whatsapp' || current.driver !== 'baileys') return null
    return current
  }

  function live() {
    if (!health.ok || !socket || !phone || !inbox || devicePhone(socket.user?.id) !== phone) return null
    const current = account()
    if (!current || current.cursor.whatsapp?.phone !== phone) return null
    return { socket, inbox, allowed: new Set(current.config.allowlist) }
  }

  function listen<K extends keyof BaileysEventMap>(
    connection: WhatsappSocket, event: K, receive: (payload: BaileysEventMap[K]) => void,
  ) {
    const handler = (payload: BaileysEventMap[K]) => {
      if (socket !== connection) return
      try { receive(payload) } catch { fail('Could not process a WhatsApp update.') }
    }
    connection.ev.on(event, handler)
    subscriptions.push(() => connection.ev.off(event, handler))
  }

  function receiveOn(connection: WhatsappSocket) {
    listen(connection, 'lid-mapping.update', (mapping) => inbox?.mapLid(mapping))
    listen(connection, 'messaging-history.set', (history) => {
      if (!inbox) return
      for (const mapping of history.lidPnMappings ?? []) inbox.mapLid(mapping)
      // Baileys supplies history newest first. History must never trigger a live inbound action.
      for (const chat of history.chats.slice(0, MAX_CHATS).reverse()) inbox.addChat(chat)
      for (const msg of history.messages.slice(0, MAX_MESSAGES).reverse()) inbox.addMessage(msg, now())
    })
    listen(connection, 'chats.upsert', (chats) => { for (const chat of chats) inbox?.addChat(chat) })
    listen(connection, 'chats.delete', (ids) => { for (const jid of ids) inbox?.forget(jid, true) })
    listen(connection, 'messages.delete', (deleted) => {
      if ('keys' in deleted) for (const key of deleted.keys) inbox?.forgetMessage(key)
      else inbox?.forget(deleted.jid)
    })
    listen(connection, 'messages.update', (updates) => {
      for (const { key, update } of updates) {
        if ('message' in update) inbox?.forgetMessage(key)
      }
    })
    listen(connection, 'messages.upsert', ({ messages: incoming, type, requestId }) => {
      for (const message of incoming) {
        const row = inbox?.addMessage(message, now())
        if (!row || type !== 'notify' || requestId || row.isFromMe || !live()?.allowed.has(row.senderId)) continue
        for (const emit of messages) {
          try { emit({ ...row, channelId, kind: 'whatsapp', isGroup: false }) } catch { /* Never log user content. */ }
        }
      }
    })
  }

  function onClose(update: BaileysEventMap['connection.update']) {
    const error = update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
    const code = error?.output?.statusCode
    // Baileys DisconnectReason. Do not import the driver at gateway startup.
    if (code === 401 || code === 411 || code === 500) {
      fail('WhatsApp was unlinked. Pair the device again.', true)
      return
    }
    if (code === 403 || code === 440) {
      fail('WhatsApp refused or replaced this connection. Check your linked devices.')
      return
    }
    if (!devicePhone(auth?.state.creds.me?.id)) {
      fail('WhatsApp pairing expired. Start pairing again.')
      return
    }
    detach()
    const delay = Math.min(MAX_RECONNECT_MS, 1_000 * 2 ** Math.min(6, retries++))
    publish('disconnected', 'WhatsApp disconnected. Reconnecting…')
    retry = setTimeout(() => {
      retry = undefined
      void connect()
    }, delay)
    retry.unref()
  }

  async function start(pair: boolean, ticket: number): Promise<ChannelHealth> {
    if (!account()) return publish('error', 'WhatsApp channel unavailable.')
    try {
      if (!auth) {
        let session: WhatsAppAuthSession | undefined
        session = await (options.openAuth ?? openWhatsAppAuth)(dataDir, channelId, () => {
          if (session && auth === session) fail('Could not save the WhatsApp session.')
        })
        if (generation !== ticket) {
          await session.close()
          return health
        }
        auth = session
      }
      const session = auth
      const restored = devicePhone(session.state.creds.me?.id)
      if (session.state.creds.me && !restored) {
        fail('Could not verify the linked WhatsApp account.', true)
        return health
      }
      if (!restored && !pair) {
        await stop(false, false)
        return health
      }
      if (!restored) publish('pairing')
      const connection = await (options.makeSocket ?? makeSocket)({
        auth: session.state, logger: silent, markOnlineOnConnect: false,
        syncFullHistory: false, autoImportGroupHistory: false, emitOwnEvents: false,
        enableRecentMessageCache: false, enableAutoSessionRecreation: false, maxMsgRetryCount: 0,
        getMessage: async () => undefined,
        shouldIgnoreJid: (jid) => !directJid(jid),
      })
      if (ticket !== generation || !account()) {
        await connection.end(undefined)
        return health
      }
      socket = connection
      let firstQr = true
      listen(connection, 'creds.update', (update) => {
        const expected = phone ?? restored
        if (expected && update.me && devicePhone(update.me.id) !== expected) {
          fail('The linked WhatsApp account changed. Pair again.', true)
          return
        }
        if (update.me && qr) clearQr()
        void session.saveCreds(update).catch(() => {
          if (session === auth) fail('Could not save the WhatsApp session.')
        })
      })
      listen(connection, 'connection.update', (update) => {
        if (update.connection === 'close') return onClose(update)
        if (update.reachoutTimeLock) restricted = update.reachoutTimeLock.isActive === true
        if (update.connection === 'open') {
          const current = devicePhone(connection.user?.id)
          const saved = devicePhone(session.state.creds.me?.id)
          if (!current || current !== saved || (restored && current !== restored) || (phone && current !== phone)) {
            fail('Could not verify the linked WhatsApp account. Pair again.', true)
            return
          }
          clearQr()
          phone = current
          inbox ??= createWhatsappInbox(current)
          retries = 0
          publish('connected')
        } else if (update.qr) {
          if (!pair || restored || phone || update.qr.length > 4_096) {
            fail('WhatsApp needs a new explicit pairing.', true)
            return
          }
          const ttl = firstQr ? 60_000 : 20_000
          firstQr = false
          clearQr()
          qr = update.qr
          qrTimer = setTimeout(() => { qr = null; publish('pairing') }, ttl)
          qrTimer.unref()
          publish('pairing')
        }
      })
      receiveOn(connection)
      return health
    } catch {
      if (generation === ticket) fail('Could not open the WhatsApp session.')
      return health
    }
  }

  async function connect({ pair = false } = {}): Promise<ChannelHealth> {
    if (closing) await closing
    if (pending) return pending
    if (socket || retry) return health
    pending = start(pair, ++generation).finally(() => { pending = undefined })
    return pending
  }

  return {
    channelId, kind: 'whatsapp', driver: 'baileys',
    connect,
    disconnect: () => stop(false, false),
    logout: () => stop(true, true),
    status: () => ({ ...health }),
    healthCheck: async () => ({ ...health }),
    getPairingQr: () => qr,
    onHealthChange(handler) { changes.add(handler); return () => changes.delete(handler) },
    onMessage(handler) { messages.add(handler); return () => messages.delete(handler) },
    async listChats(opts) {
      const current = live()
      return current?.inbox.list(current.allowed, opts?.limit) ?? []
    },
    async resolveVerifiedTarget(to) {
      const current = live()
      const target = current?.inbox.target(to)
      return target && current?.allowed.has(target.handle) ? target : null
    },
    async readMessages(chatId, opts) {
      const current = live()
      const target = current?.inbox.target(chatId)
      if (!current || !target || target.chatGuid !== chatId || !current.allowed.has(target.handle)) return []
      return current.inbox.read(chatId, opts?.limit, opts?.beforeTimestamp)
    },
    async sendMessage(input): Promise<SendMessageResult> {
      const current = live()
      const target = current?.inbox.target(input.to)
      if (!current || !target || !current.allowed.has(target.handle) || input.chatGuid !== target.chatGuid ||
        input.replyToId !== undefined || !input.text.trim() || input.text.includes('\0') ||
        input.text.length > MAX_SEND_TEXT_CHARS || Buffer.from(input.text).toString('utf8') !== input.text) {
        return { status: 'failed', error: 'WhatsApp chat or message is no longer eligible for sending.' }
      }
      if (restricted || sending || now() < sendAfter) {
        return { status: 'failed', error: 'WhatsApp sending is currently limited. Review and try again later.' }
      }
      sending = true
      sendAfter = now() + SEND_INTERVAL_MS
      const uncertain = { status: 'uncertain', detail: 'Delivery was not confirmed. Check WhatsApp before retrying.' } as const
      try {
        const sent = await current.socket.sendMessage(target.chatGuid, { text: input.text, linkPreview: null })
        if (!sent || !validMessageId(sent.key.id) || socket !== current.socket) return uncertain
        return { status: 'succeeded', summary: 'WhatsApp accepted the approved message.', externalId: sent.key.id }
      } catch {
        return uncertain
      } finally {
        sending = false
      }
    },
  }
}
