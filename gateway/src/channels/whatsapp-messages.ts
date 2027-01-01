import type { Chat, LIDMapping, WAMessage, WAMessageKey } from '@whiskeysockets/baileys'
import { sanitizeChannelText } from './sanitize.js'
import { whatsappJid, whatsappPhone } from './store.js'
import type { ChannelChat, ChannelMessage, ResolvedChannelTarget } from './types.js'

export const MAX_CHATS = 256
export const MAX_MESSAGES = 512
const MAX_ALIASES = 1_024
const LID = /^\d{1,24}@lid$/
const PHONE_JID = /^([1-9]\d{5,14})@s\.whatsapp\.net$/

export function devicePhone(jid?: string): string | undefined {
  const digits = jid?.match(/^([1-9]\d{5,14})(?::\d{1,5})?@s\.whatsapp\.net$/)?.[1]
  return digits && '+' + digits
}

// Only transport envelopes may include a device suffix. Never accept one in a tool's recipient.
export function directJid(raw?: string | null): string | undefined {
  const jid = raw?.replace(/:\d{1,5}(?=@)/, '')
  return jid && (PHONE_JID.test(jid) || LID.test(jid)) ? jid : undefined
}

export function validMessageId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)
}

function limit(value: number | undefined, fallback: number, max: number) {
  return value && Number.isFinite(value) ? Math.max(1, Math.min(max, Math.floor(value))) : fallback
}

function timestamp(seconds: unknown, fallback: number): number {
  const ms = Number(seconds) * 1000
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8_640_000_000_000_000 ? ms : fallback
}

function cap<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) map.delete(map.keys().next().value!)
}

// Keep only normalized metadata and bounded, redacted text. No raw protobufs, media keys or download URLs.
export function createWhatsappInbox(ownPhone: string) {
  const aliases = new Map<string, string | null>()
  const chats = new Map<string, ChannelChat>()
  const messages = new Map<string, ChannelMessage>()

  function mapLid(mapping: LIDMapping) {
    const lid = directJid(mapping.lid)
    const pn = directJid(mapping.pn)
    if (!lid || !pn || !LID.test(lid) || !PHONE_JID.test(pn)) return
    // Never derive a phone number from the digits of a LID. Conflicting bindings fail closed.
    const previous = aliases.get(lid)
    if (previous && previous !== pn) forget(previous, true)
    aliases.set(lid, previous !== undefined && previous !== pn ? null : pn)
    cap(aliases, MAX_ALIASES)
  }

  function jidFor(raw?: string | null, alt?: string | null): string | undefined {
    raw = directJid(raw)
    if (!raw) return
    if (alt) {
      alt = directJid(alt)
      if (!alt) return
    }
    if (LID.test(raw)) {
      if (alt) {
        if (!PHONE_JID.test(alt)) return
        mapLid({ lid: raw, pn: alt })
      }
      return aliases.get(raw) ?? undefined
    }
    if (alt && alt !== raw) {
      if (!LID.test(alt)) return
      mapLid({ lid: alt, pn: raw })
      if (!aliases.get(alt)) return
    }
    return raw
  }

  function remember(jid: string, at: number, name?: string | null) {
    const phone = devicePhone(jid)
    if (!phone || phone === ownPhone) return
    const prev = chats.get(jid)
    if (prev && (prev.lastMessageAt ?? 0) > at && !name) return prev
    const chat: ChannelChat = {
      chatId: jid, handle: phone, isGroup: false, service: 'WhatsApp',
      displayName: (name && sanitizeChannelText(name, 160)) || prev?.displayName || phone,
      lastMessageAt: Math.max(at, prev?.lastMessageAt ?? 0) || null,
    }
    chats.delete(jid)
    chats.set(jid, chat)
    cap(chats, MAX_CHATS)
    return chat
  }

  function addChat(chat: Chat) {
    const jid = jidFor(chat.id, chat.id && LID.test(chat.id) ? chat.pnJid : chat.lidJid)
    if (jid) remember(jid, timestamp(chat.conversationTimestamp, 0), chat.displayName || chat.name)
  }

  function addMessage(msg: WAMessage, now: number): ChannelMessage | undefined {
    const { key, message } = msg
    if (!key || !validMessageId(key.id) || typeof key.fromMe !== 'boolean' || !message ||
      key.isViewOnce || msg.broadcast || msg.isGroupStatus || msg.statusKind ||
      message.viewOnceMessage || message.viewOnceMessageV2 || message.ephemeralMessage) return
    const jid = jidFor(key.remoteJid, key.remoteJidAlt)
    if (!jid || (key.participant && jidFor(key.participant, key.participantAlt) !== jid)) return
    const id = jid + ':' + key.id
    if (messages.has(id)) return
    const media = message.imageMessage ?? message.videoMessage ?? message.documentMessage ?? message.audioMessage
    const caption = message.imageMessage?.caption ?? message.videoMessage?.caption ?? message.documentMessage?.caption
    const text = sanitizeChannelText(message.conversation || message.extendedTextMessage?.text || caption || '')
    if (!text && !media) return
    const at = timestamp(msg.messageTimestamp, now)
    const chat = remember(jid, at, key.fromMe ? undefined : msg.pushName)
    if (!chat) return
    const size = Number(media?.fileLength)
    const row: ChannelMessage = {
      chatId: jid, externalId: key.id, senderId: key.fromMe ? 'me' : chat.handle,
      isFromMe: key.fromMe, text, timestamp: at,
      attachments: media ? [{
        ...(media.mimetype && /^[\w.+-]+\/[\w.+-]+$/.test(media.mimetype) ? { mimeType: media.mimetype.slice(0, 100) } : {}),
        ...(Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
      }] : [],
    }
    messages.set(id, row)
    cap(messages, MAX_MESSAGES)
    return row
  }

  function forget(raw: string, removeChat = false) {
    const jid = jidFor(raw)
    if (!jid) return
    if (removeChat) chats.delete(jid)
    for (const [id, row] of messages) if (row.chatId === jid) messages.delete(id)
  }

  function forgetMessage(key: WAMessageKey) {
    const jid = jidFor(key.remoteJid, key.remoteJidAlt)
    if (jid && key.id) messages.delete(jid + ':' + key.id)
  }

  function target(to: string): ResolvedChannelTarget | null {
    const phone = PHONE_JID.test(to) ? devicePhone(to) : whatsappPhone(to)
    const chat = phone && chats.get(whatsappJid(phone))
    return chat ? {
      chatGuid: chat.chatId, handle: chat.handle, displayName: chat.displayName, isGroup: false, service: 'WhatsApp',
    } : null
  }

  function list(allowed: ReadonlySet<string>, count?: number): ChannelChat[] {
    const latest = new Map<string, ChannelMessage>()
    for (const row of messages.values()) {
      if ((latest.get(row.chatId)?.timestamp ?? 0) <= row.timestamp) latest.set(row.chatId, row)
    }
    return [...chats.values()].sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
      .slice(0, limit(count, 40, 200)).map((chat) => {
        const preview = allowed.has(chat.handle) && latest.get(chat.chatId)?.text
        return { ...chat, ...(preview ? { lastMessagePreview: sanitizeChannelText(preview, 240) } : {}) }
      })
  }

  function read(jid: string, count?: number, before = Infinity) {
    return [...messages.values()].filter((m) => m.chatId === jid && m.timestamp < before)
      .sort((a, b) => a.timestamp - b.timestamp).slice(-limit(count, 20, 100))
      .map((m) => ({ ...m, attachments: m.attachments.map((a) => ({ ...a })) }))
  }

  return { addChat, addMessage, mapLid, forget, forgetMessage, target, list, read }
}
