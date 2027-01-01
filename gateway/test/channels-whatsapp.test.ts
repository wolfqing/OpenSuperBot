import { EventEmitter } from 'node:events'
import type { AuthenticationCreds, UserFacingSocketConfig, WAMessage } from '@whiskeysockets/baileys'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openDb, upsertBot } from '../src/db.js'
import { createChannelManager } from '../src/channels/manager.js'
import { createChannelAccount, getChannelAccount, setChannelBotGrants, updateChannelAccount } from '../src/channels/store.js'
import type { InboundMessage } from '../src/channels/types.js'
import type { WhatsAppAuthSession } from '../src/channels/whatsapp-auth.js'
import { createWhatsappAdapter, type WhatsappSocket } from '../src/channels/whatsapp-baileys.js'

const self = '14155550100:4@s.whatsapp.net'
const peer = '14155550101@s.whatsapp.net'
const phone = '+14155550101'
const lid = '987654321@lid'
const draft = { to: phone, chatGuid: peer, text: 'Approved https://example.test/page' }

function message(id: string, jid = peer, text = 'Hello', timestamp = 1000): WAMessage {
  return {
    key: { id, remoteJid: jid, fromMe: false },
    messageTimestamp: timestamp,
    message: { conversation: text },
  }
}

function fixture(paired = true) {
  vi.useFakeTimers()
  const db = openDb(':memory:')
  upsertBot(db, { id: 'scout', name: 'Scout', role: '', emoji: '', soul_path: '' })
  const account = createChannelAccount(db, { kind: 'whatsapp', driver: 'baileys' })
  const channelId = account.id
  const creds = { me: paired ? { id: self } : undefined } as AuthenticationCreds
  const session = {
    state: { creds, keys: { get: async () => ({}), set: async () => {} } },
    saveCreds: vi.fn(async (update?: Partial<AuthenticationCreds>) => { Object.assign(creds, update) }),
    close: vi.fn(async () => {}),
    clear: vi.fn(async () => { creds.me = undefined }),
  } satisfies WhatsAppAuthSession
  const clearAuth = vi.fn(async () => {})
  const send = vi.fn<WhatsappSocket['sendMessage']>(async () => ({
    key: { id: 'outbound', remoteJid: peer, fromMe: true },
  }))
  const end = vi.fn(async () => {})
  const logout = vi.fn(async () => {})
  const events: EventEmitter[] = []
  const socketFactory = vi.fn((_config: UserFacingSocketConfig): WhatsappSocket => {
    const ev = new EventEmitter()
    events.push(ev)
    return { ev, get user() { return creds.me }, sendMessage: send, end, logout }
  })
  const adapter = createWhatsappAdapter({
    db, channelId, dataDir: 'unused', makeSocket: socketFactory, clearAuth, openAuth: async () => session,
  })
  const manager = createChannelManager({ db, createAdapter: () => adapter, whatsappAvailable: true })
  const incoming: InboundMessage[] = []
  manager.onInbound((msg) => incoming.push(msg))
  const event = () => events.at(-1)!
  const connection = (update: object) => event().emit('connection.update', update)
  const drop = (statusCode: number) => connection({
    connection: 'close', lastDisconnect: { error: { output: { statusCode } } },
  })
  function authorize() {
    updateChannelAccount(db, channelId, { config: { allowlist: [phone] } })
    setChannelBotGrants(db, channelId, [{ botId: 'scout', canRead: true, canSend: true }])
  }
  async function open() {
    await manager.ensureAdapter(channelId)
    connection({ connection: 'open' })
    authorize()
  }
  onTestFinished(async () => {
    await manager.stopAll()
    if (db.open) db.close()
    vi.useRealTimers()
  })
  return { db, channelId, adapter, manager, socketFactory, incoming, send, end, logout, session, clearAuth,
    open, event, connection, drop, authorize }
}

describe('WhatsApp linked device with a local simulated socket', () => {
  it('only pairs on an explicit request, rotates private QR data and restores the verified phone after restart', async () => {
    const { manager, channelId, adapter, event, connection, drop, socketFactory, session } = fixture(false)
    const updates: unknown[] = []
    adapter.onHealthChange?.((health) => updates.push(health))
    await manager.startAll()
    expect(socketFactory).not.toHaveBeenCalled()
    expect((await manager.testChannel(channelId))?.status).toBe('pairing')
    connection({ qr: 'fixture-first' })
    connection({ qr: 'fixture-second' })
    expect(adapter.getPairingQr?.()).toBe('fixture-second')
    expect(JSON.stringify([updates, manager.snapshot()])).not.toContain('fixture-')
    const config = socketFactory.mock.calls[0]![0]
    expect(config.logger?.child({}).level).toBe('silent')
    expect(config).toMatchObject({ syncFullHistory: false, markOnlineOnConnect: false, enableRecentMessageCache: false })
    expect(config.shouldIgnoreJid?.('status@broadcast')).toBe(true)
    expect(config.shouldIgnoreJid?.('14155550101:3@s.whatsapp.net')).toBe(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(adapter.getPairingQr?.()).toBeNull()
    event().emit('creds.update', { me: { id: self } })
    expect(session.saveCreds).toHaveBeenCalledTimes(1)
    drop(515)
    expect(adapter.getPairingQr?.()).toBeNull()
    await vi.advanceTimersByTimeAsync(1000)
    expect(socketFactory).toHaveBeenCalledTimes(2)
    connection({ connection: 'open' })
    expect(manager.snapshot().channels[0]).toMatchObject({ status: 'connected', phone: '+14155550100' })
    await manager.stopAll()
    expect(session.close).toHaveBeenCalled()
    expect(session.clear).not.toHaveBeenCalled()
  })

  it('requires a real direct chat and ignores unresolved LIDs, groups, statuses and self echoes', async () => {
    const { adapter, incoming, event, open } = fixture()
    await open()
    event().emit('contacts.upsert', [{ id: peer, name: 'Contact only' }])
    expect(await adapter.resolveVerifiedTarget(phone)).toBeNull()
    const untrusted = ['999@g.us', 'status@broadcast', '555@newsletter', '123@broadcast', lid, '14155550100@s.whatsapp.net']
    event().emit('messages.upsert', { type: 'notify', messages: untrusted.map((id, i) => message('ignored-' + i, id)) })
    expect(await adapter.listChats()).toEqual([])
    expect(incoming).toEqual([])
    const first = message('m1', '987654321:4@lid', 'Verification code: 123456')
    first.key.remoteJidAlt = '14155550101:3@s.whatsapp.net'
    const sent = message('m2', peer)
    sent.key.fromMe = true
    const other = message('m3', '14155550102@s.whatsapp.net', 'Private')
    event().emit('messages.upsert', { type: 'notify', messages: [first, first, sent, other] })
    expect(incoming).toHaveLength(1)
    expect(incoming[0]).toMatchObject({ senderId: phone, chatId: peer, text: expect.stringContaining('[redacted-otp]') })
    expect(await adapter.resolveVerifiedTarget(phone)).toMatchObject({ chatGuid: peer, isGroup: false })
    expect(await adapter.resolveVerifiedTarget(lid)).toBeNull()
    expect(await adapter.readMessages('14155550102@s.whatsapp.net')).toEqual([])
    expect(JSON.stringify(await adapter.listChats())).not.toContain('Private')
    const conflict = message('m4', lid)
    conflict.key.remoteJidAlt = '14155550102@s.whatsapp.net'
    event().emit('messages.upsert', { type: 'notify', messages: [conflict, message('m5', lid)] })
    expect(incoming).toHaveLength(1)
    expect(await adapter.resolveVerifiedTarget(phone)).toBeNull()
    event().emit('chats.upsert', [{ id: peer }])
    expect(await adapter.resolveVerifiedTarget(phone)).toMatchObject({ chatGuid: peer })
    event().emit('chats.delete', [peer])
    expect(await adapter.resolveVerifiedTarget(phone)).toBeNull()
    expect(await adapter.readMessages(peer)).toEqual([])
  })

  it('bounds history, filters attachment metadata and never turns history into inbound notifications', async () => {
    const { adapter, incoming, event, open } = fixture()
    await open()
    const messages = Array.from({ length: 550 }, (_, i) => message('n' + i, lid, 'Line ' + i, 1000 + i)).reverse()
    event().emit('messaging-history.set', { lidPnMappings: [{ lid, pn: peer }], chats: [{ id: lid }], messages })
    expect(incoming).toEqual([])
    expect(await adapter.readMessages(peer, { beforeTimestamp: 1_038_000 })).toEqual([])
    expect(await adapter.readMessages(peer, { limit: 500 })).toHaveLength(100)
    const doc = message('doc', peer, '', 2000)
    doc.message = { documentMessage: { mimetype: 'application/pdf', fileName: 'private.pdf', fileLength: 125 } }
    event().emit('messages.upsert', { type: 'append', messages: [doc] })
    expect(incoming).toEqual([])
    const last = await adapter.readMessages(peer, { limit: 1 })
    expect(last[0]?.attachments).toEqual([{ mimeType: 'application/pdf', sizeBytes: 125 }])
    event().emit('messages.delete', { keys: [doc.key] })
    expect((await adapter.readMessages(peer, { limit: 1 }))[0]?.externalId).toBe('n549')
  })

  it('honors frozen approvals, rejects rather than queues rapid sends and never retries an uncertain send', async () => {
    const { manager, adapter, db, channelId, open, send, event } = fixture()
    await open()
    expect((await adapter.sendMessage(draft)).status).toBe('failed')
    event().emit('chats.upsert', [{ id: peer }])
    expect((await adapter.sendMessage({ ...draft, chatGuid: '123@g.us' })).status).toBe('failed')
    const frozen = {
      version: 1 as const, kind: 'channel_send' as const, channelKind: 'whatsapp' as const, channelId,
      channelLabel: 'WhatsApp', accountBinding: getChannelAccount(db, channelId)!.cursor.whatsapp!.binding,
      ...draft, operationId: 'operation-1',
    }
    expect((await manager.executeSend(frozen, 'scout')).status).toBe('succeeded')
    expect(send).toHaveBeenCalledWith(peer, { text: draft.text, linkPreview: null })
    expect((await manager.executeSend({ ...frozen, operationId: 'operation-2' }, 'scout')).status).toBe('failed')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(send).toHaveBeenCalledTimes(1)
    expect((await manager.executeSend(frozen, 'scout')).status).toBe('failed')
    send.mockRejectedValueOnce(new Error('sensitive socket error'))
    const uncertain = await adapter.sendMessage(draft)
    expect(uncertain.status).toBe('uncertain')
    expect(JSON.stringify(uncertain)).not.toContain('sensitive')
    updateChannelAccount(db, channelId, { config: { allowlist: [] } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await adapter.sendMessage(draft)).status).toBe('failed')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('backs off, ignores stale socket events, and cancels reconnect timers on disconnect', async () => {
    const { adapter, event, drop, open, socketFactory } = fixture()
    await open()
    const stale = event()
    drop(408)
    stale.emit('connection.update', { connection: 'open' })
    expect(adapter.status().ok).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(socketFactory).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(socketFactory).toHaveBeenCalledTimes(2)
    drop(503)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(socketFactory).toHaveBeenCalledTimes(2)
    await adapter.disconnect()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socketFactory).toHaveBeenCalledTimes(2)
  })

  it('wipes remote logouts and local authorizations, and does not restore the socket', async () => {
    const { adapter, db, channelId, session, drop, open, socketFactory } = fixture()
    await open()
    drop(401)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(adapter.status().ok).toBe(false)
    expect(getChannelAccount(db, channelId)?.config.allowlist).toEqual([])
    expect(getChannelAccount(db, channelId)?.cursor.whatsapp).toBeUndefined()
    expect(session.clear).toHaveBeenCalledOnce()
    expect(socketFactory).toHaveBeenCalledOnce()
  })

  it('revokes old access if a linked device changes identity', async () => {
    const { adapter, db, channelId, session, event, open } = fixture()
    await open()
    event().emit('chats.upsert', [{ id: peer }])
    event().emit('creds.update', { me: { id: '14155550103:2@s.whatsapp.net' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(adapter.status().ok).toBe(false)
    expect(getChannelAccount(db, channelId)?.cursor.whatsapp).toBeUndefined()
    expect(session.clear).toHaveBeenCalledOnce()
    expect(await adapter.readMessages(peer)).toEqual([])
    expect((await adapter.sendMessage(draft)).status).toBe('failed')
  })

  it('shuts down instead of keeping an unpersisted session alive after an auth write failure', async () => {
    const { adapter, session, event, open, end, socketFactory } = fixture()
    await open()
    session.saveCreds.mockRejectedValueOnce(new Error('private fixture detail'))
    const stale = event()
    stale.emit('creds.update', {})
    await vi.advanceTimersByTimeAsync(1)
    expect(adapter.status().ok).toBe(false)
    expect(adapter.status().detail).not.toContain('private fixture detail')
    expect(end).toHaveBeenCalledOnce()
    expect(session.close).toHaveBeenCalledOnce()
    stale.emit('connection.update', { connection: 'open' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(socketFactory).toHaveBeenCalledOnce()
    expect(adapter.status().ok).toBe(false)
  })

  it('can wipe a closed session without connecting and unlinks a live session once', async () => {
    const { adapter, clearAuth, session, open, logout, socketFactory } = fixture()
    await adapter.logout?.()
    expect(clearAuth).toHaveBeenCalledOnce()
    expect(socketFactory).not.toHaveBeenCalled()
    await open()
    await adapter.logout?.()
    expect(logout).toHaveBeenCalledOnce()
    expect(session.clear).toHaveBeenCalledOnce()
    expect(adapter.getPairingQr?.()).toBeNull()
  })
})
