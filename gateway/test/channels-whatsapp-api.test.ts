import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountChannels } from '../src/channels/api.js'
import { createChannelManager } from '../src/channels/manager.js'
import { executeChannelTool } from '../src/channels/tools.js'
import type { ChannelHealth, FrozenChannelExecution } from '../src/channels/types.js'
import { ensureDmThread, openDb, upsertBot } from '../src/db.js'
import { createHub } from '../src/hub.js'

const phone = '+14155550101'
const chatGuid = '14155550101@s.whatsapp.net'
const owner = '+14155550102'
const paired: ChannelHealth = { ok: true, status: 'connected', platformSupported: true, phone: owner }
const pairedSettings = {
  allowlist: ['+1 (415) 555-0101'],
  botGrants: [{ botId: 'sorter', canRead: true, canSend: true }],
}

async function fixture() {
  const db = openDb(':memory:')
  upsertBot(db, { id: 'sorter', name: 'Sorter', emoji: '', role: '', soul_path: '' })
  ensureDmThread(db, 'sorter')
  const app = new Hono()
  const hub = createHub()
  const events: string[] = []
  hub.add({ send: (raw) => { events.push(raw) } })
  let health: ChannelHealth = { ok: false, status: 'pairing', platformSupported: true }
  let change: ((health: ChannelHealth) => void) | undefined
  let pending: Promise<void> | undefined
  function delayReads() {
    let release!: () => void
    pending = new Promise<void>((resolve) => { release = resolve })
    return release
  }
  const logout = vi.fn(async () => {})
  const disconnect = vi.fn(async () => {})
  const sendMessage = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'Accepted.' }))
  const manager = createChannelManager({
    db, hub, whatsappAvailable: true,
    createAdapter: (account) => ({
      channelId: account.id, kind: 'whatsapp', driver: 'baileys',
      connect: async (opts) => {
        expect(opts?.pair).toBe(true)
        return health
      },
      status: () => health, healthCheck: async () => health, disconnect, logout,
      getPairingQr: () => 'temporary-pairing-material',
      onHealthChange: (handler) => {
        change = handler
        return () => { change = undefined }
      },
      onMessage: () => () => {},
      listChats: async () => {
        await pending
        return [{ chatId: chatGuid, handle: phone, displayName: 'Test', isGroup: false, lastMessageAt: 1234 }]
      },
      readMessages: async () => [{
        externalId: 'x', chatId: chatGuid, senderId: phone, isFromMe: false,
        text: 'Your code is 123456', attachments: [], timestamp: 1234,
      }],
      resolveVerifiedTarget: async () => {
        await pending
        return { chatGuid, handle: phone, displayName: 'Test', isGroup: false }
      },
      sendMessage,
    }),
  })
  mountChannels(app, { db, manager, hub, platform: 'linux' })
  const request = (method: string, url: string, payload?: unknown) => app.request(url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  const created = await request('POST', '/api/channels', { kind: 'whatsapp' })
  expect(created.status).toBe(201)
  expect(await created.text()).not.toContain('temporary-pairing-material')
  const id = manager.snapshot().channels[0]!.id
  const path = `/api/channels/${id}`
  const update = (next: ChannelHealth) => { health = next; change?.(next) }
  const grant = async () => {
    update(paired)
    expect((await request('PATCH', path, pairedSettings)).status).toBe(200)
  }
  const hold = async () => {
    const result = await executeChannelTool({
      db, manager, botId: 'sorter', threadId: 'dm:sorter', name: 'channel_send_message',
      args: { channel_id: id, to: chatGuid, text: 'Draft' },
      events: { onStatus: () => {}, onMessage: () => {} },
    })
    expect(result.ok).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled()
    const row = db.prepare('SELECT execution_json FROM approvals ORDER BY id DESC LIMIT 1').get() as { execution_json: string }
    return JSON.parse(row.execution_json) as FrozenChannelExecution
  }
  return { db, manager, events, request, id, path, update, grant, hold, logout, disconnect, sendMessage, delayReads }
}

describe('WhatsApp pairing and account isolation', () => {
  let f: Awaited<ReturnType<typeof fixture>>
  afterEach(async () => {
    await f.manager.stopAll()
    f.db.close()
  })

  it('keeps QR data off snapshots, events and disk, and stops returning it on connection', async () => {
    f = await fixture()
    const { request, path, manager, events, db, update } = f
    expect((await request('POST', '/api/channels', { kind: 'whatsapp' })).status).toBe(409)
    expect((await request('PATCH', path, pairedSettings)).status).toBe(409)
    update({ ok: false, status: 'pairing', platformSupported: true })
    const qr = await request('GET', path + '/qr')
    expect(qr.headers.get('Cache-Control')).toBe('no-store')
    expect(await qr.json()).toMatchObject({ qr: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(events.join('')).toContain('channel_qr_updated')
    expect(events.join('')).not.toContain('temporary-pairing-material')
    expect(JSON.stringify(manager.snapshot())).not.toContain('temporary-pairing-material')
    expect(db.serialize().includes(Buffer.from('temporary-pairing-material'))).toBe(false)
    update(paired)
    expect(await (await request('GET', path + '/qr')).json()).toEqual({ qr: null })
    expect(manager.snapshot().channels[0]).toMatchObject({ phone: owner, status: 'connected', allowlist: [] })
    for (const invalid of ['555', 'user@test.invalid', '123456@g.us', 'iMessage;-;+14155550101']) {
      expect((await request('PATCH', path, { allowlist: [invalid] })).status).toBe(400)
    }
    expect((await request('PATCH', path, { allowGroups: true })).status).toBe(400)
  })

  it('accepts direct chats only, masks codes, and dispatches an approved operation at most once', async () => {
    f = await fixture()
    await f.grant()
    const read = await f.manager.readAllowlistedMessages(f.id, chatGuid, { botId: 'sorter' })
    expect(read.messages[0]!.text).toContain('[redacted-otp]')
    await expect(f.manager.readAllowlistedMessages(f.id, '14155550101@g.us', { botId: 'sorter' })).rejects.toThrow()
    const frozen = await f.hold()
    expect(frozen).toMatchObject({ channelKind: 'whatsapp', to: phone, chatGuid })
    expect((await f.manager.executeSend({ ...frozen, chatGuid: '14155550101@g.us' }, 'sorter')).status).toBe('failed')
    expect((await f.manager.executeSend(frozen, 'sorter')).status).toBe('succeeded')
    expect((await f.manager.executeSend(frozen, 'sorter')).status).toBe('failed')
    expect(f.sendMessage).toHaveBeenCalledExactlyOnceWith({ to: phone, chatGuid, text: 'Draft' })
  })

  it('preserves same-device reconnects but revokes grants and frozen approvals after a new pairing', async () => {
    f = await fixture()
    await f.grant()
    const frozen = await f.hold()
    f.update({ ok: false, status: 'disconnected', platformSupported: true })
    expect((await f.manager.executeSend(frozen, 'sorter')).status).toBe('failed')
    f.update(paired)
    expect(f.manager.snapshot().channels[0]!.allowlist).toEqual([phone])
    f.update({ ...paired, phone: '+14155550103' })
    expect(f.manager.snapshot().channels[0]!.allowlist).toEqual([])
    expect(f.manager.snapshot().botGrants.sorter).toBeUndefined()
    await f.grant()
    expect((await f.manager.executeSend(frozen, 'sorter')).status).toBe('failed')
    expect(f.sendMessage).not.toHaveBeenCalled()
  })

  it('drops in-flight results even if the same contact gets reauthorized after switching accounts', async () => {
    f = await fixture()
    await f.grant()
    const release = f.delayReads()
    const chats = f.manager.listAllowlistedChats(f.id, { botId: 'sorter' })
    const discover = f.manager.discoverChatsForOperator(f.id)
    const messages = f.manager.readAllowlistedMessages(f.id, phone, { botId: 'sorter' })
    f.update({ ...paired, phone: '+14155550103' })
    await f.grant()
    release()
    await expect(messages).rejects.toThrow()
    expect(await chats).toEqual([])
    expect(await discover).toEqual([])
    f.update({ ok: false, status: 'disconnected', platformSupported: true })
    await expect(f.manager.discoverChatsForOperator(f.id)).rejects.toThrow()
    expect((await f.request('PATCH', f.path, { botGrants: [] })).status).toBe(200)
    expect((await f.request('PATCH', f.path, pairedSettings)).status).toBe(409)
    await f.manager.stopAll()
    expect(f.disconnect).toHaveBeenCalledOnce()
    expect(f.logout).not.toHaveBeenCalled()
  })

  it('revokes access immediately and keeps a failed logout retryable', async () => {
    f = await fixture()
    await f.grant()
    f.logout.mockRejectedValueOnce(new Error('sensitive driver error'))
    const failed = await f.request('DELETE', f.path)
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('sensitive')
    expect(f.manager.snapshot().channels).toHaveLength(1)
    expect(f.manager.snapshot().channels[0]).toMatchObject({ status: 'disconnected', allowlist: [] })
    expect(f.manager.snapshot().botGrants.sorter).toBeUndefined()
    expect((await f.request('DELETE', f.path)).status).toBe(200)
    expect(f.manager.snapshot().channels).toHaveLength(0)
    expect(f.manager.snapshot().botGrants.sorter).toBeUndefined()
    expect(f.logout).toHaveBeenCalledTimes(2)
  })
})
