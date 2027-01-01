import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openDb, schemaVersion, SCHEMA_VERSION, upsertBot } from '../src/db.js'
import { createChannelManager } from '../src/channels/manager.js'
import { sanitizeChannelText } from '../src/channels/sanitize.js'
import {
  createChannelAccount,
  deleteChannelAccount,
  getBotChannelGrant,
  handlesMatch,
  isHandleAllowlisted,
  listBotChannelGrants,
  markChannelMessageSeen,
  normalizeHandle,
  pruneChannelDedup,
  setBotChannelGrants,
  updateChannelAccount,
} from '../src/channels/store.js'
import type { ChannelAdapter, FrozenChannelExecution, InboundMessage } from '../src/channels/types.js'

const botId = 'sorter'
function openTestDb() {
  const db = openDb(':memory:')
  upsertBot(db, { id: botId, name: 'Sorter', emoji: '', role: 'Sorting', soul_path: '' })
  return db
}

function makeMockAdapter(channelId: string): {
  adapter: ChannelAdapter
  emit: (msg: InboundMessage) => void
  sendMock: ReturnType<typeof vi.fn>
} {
  let listener: ((msg: InboundMessage) => void) | null = null
  const sendMock = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'sent ok' }))
  const adapter: ChannelAdapter = {
    channelId,
    kind: 'imessage',
    driver: 'macos_local',
    connect: async () => ({ ok: true, status: 'connected', platformSupported: true }),
    disconnect: async () => {},
    status: () => ({ ok: true, status: 'connected', platformSupported: true }),
    healthCheck: async () => ({ ok: true, status: 'connected', platformSupported: true }),
    onMessage: (fn) => {
      listener = fn
      return () => { listener = null }
    },
    listChats: async () => [
      {
        chatId: 'iMessage;-;+14155550101',
        handle: '+14155550101',
        displayName: 'Alice',
        isGroup: false,
        service: 'iMessage',
        lastMessageAt: 1_700_000_000_000,
        lastMessagePreview: 'Your verification code is 849201',
      },
      {
        chatId: 'iMessage;-;+14155559999',
        handle: '+14155559999',
        displayName: 'Private Family',
        isGroup: false,
        service: 'iMessage',
        lastMessageAt: 1_700_000_000_500,
        lastMessagePreview: 'Dinner at 7pm',
      },
      {
        chatId: 'iMessage;+;chat12345',
        handle: 'chat12345',
        displayName: 'Weekend Group',
        isGroup: true,
        service: 'iMessage',
        lastMessageAt: 1_700_000_000_900,
        lastMessagePreview: 'See you Saturday',
      },
    ],
    readMessages: async (chatId) => [
      {
        externalId: 'm-1',
        chatId,
        senderId: '+14155550101',
        isFromMe: false,
        text: '【招商银行】您正在登录，验证码918273，5分钟内有效。重置密码 https://bank.example/reset-password?token=secret123',
        attachments: [],
        timestamp: 1_700_000_000_000,
      },
    ],
    resolveVerifiedTarget: async (to, opts) => {
      if (handlesMatch(to, '+14155550101')) {
        return {
          chatGuid: 'iMessage;-;+14155550101',
          handle: '+14155550101',
          displayName: 'Alice',
          isGroup: false,
          service: 'iMessage',
        }
      }
      if (handlesMatch(to, '+14155559999')) {
        return {
          chatGuid: 'iMessage;-;+14155559999',
          handle: '+14155559999',
          displayName: 'Private Family',
          isGroup: false,
          service: 'iMessage',
        }
      }
      if (opts?.allowGroups && to === 'iMessage;+;chat12345') {
        return {
          chatGuid: 'iMessage;+;chat12345',
          handle: 'chat12345',
          displayName: 'Weekend Group',
          isGroup: true,
          service: 'iMessage',
        }
      }
      return null
    },
    sendMessage: sendMock,
  }
  return {
    adapter,
    emit: (msg) => listener?.(msg),
    sendMock,
  }
}

async function connectedChannel() {
  const db = openTestDb()
  const to = '+14155550101'
  const ch = createChannelAccount(db, {
    kind: 'imessage', driver: 'macos_local', config: { allowlist: [to], allowGroups: true },
  })
  const mock = makeMockAdapter(ch.id)
  const manager = createChannelManager({ db, createAdapter: () => mock.adapter, sendTimeoutMs: 100 })
  setBotChannelGrants(db, botId, [{ channelId: ch.id, canRead: true, canSend: true }])
  await manager.startAll()
  onTestFinished(async () => {
    vi.useRealTimers()
    await manager.stopAll()
    db.close()
  })
  const frozen: FrozenChannelExecution = {
    version: 1, kind: 'channel_send', channelId: ch.id, channelKind: ch.kind, channelLabel: ch.label,
    to, chatGuid: `iMessage;-;${to}`, text: 'hello', operationId: 'op-1',
  }
  const inbound: InboundMessage = {
    channelId: ch.id, kind: ch.kind, chatId: frozen.chatGuid!, senderId: to, isFromMe: false,
    isGroup: false, text: 'hello', attachments: [], timestamp: 1, externalId: 'm-1',
  }
  return { db, id: ch.id, manager, mock, frozen, inbound }
}

describe('channels core: schema, allowlists, sanitization & manager', () => {
  it('migrates cleanly with zero-default bot_channels and cascade delete', () => {
    const db = openTestDb()
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(29)

    const ch = createChannelAccount(db, {
      kind: 'imessage',
      driver: 'macos_local',
      label: 'My Mac iMessage',
      config: { allowlist: ['+1 (415) 555-0101', 'Alice@iCloud.com'] },
    })
    expect(ch.config.allowlist).toEqual(['+14155550101', 'Alice@iCloud.com'])
    expect(listBotChannelGrants(db, 'sorter')).toEqual([])

    setBotChannelGrants(db, 'sorter', [{ channelId: ch.id, canRead: false, canSend: true }])
    const grant = getBotChannelGrant(db, 'sorter', ch.id)
    // canSend implies canRead
    expect(grant).toMatchObject({ botId: 'sorter', channelId: ch.id, canRead: true, canSend: true })

    expect(markChannelMessageSeen(db, ch.id, 'ext-1', 1000)).toBe(true)
    expect(markChannelMessageSeen(db, ch.id, 'ext-1', 2000)).toBe(false)
    expect(pruneChannelDedup(db, 100_000_000, 60_000)).toBe(1)

    expect(deleteChannelAccount(db, ch.id)).toBe(true)
    expect(listBotChannelGrants(db, 'sorter')).toEqual([])
    db.close()
  })

  it('normalizes phone & email handles and enforces zero default exposure on empty allowlist', () => {
    expect(normalizeHandle('iMessage;-;+1 (415) 555-0199')).toBe('+14155550199')
    expect(normalizeHandle('Alice@iCloud.com')).toBe('alice@icloud.com')
    expect(handlesMatch('+1 (415) 555-0199', '14155550199')).toBe(true)
    expect(handlesMatch('iMessage;-;alice@icloud.com', 'ALICE@ICLOUD.COM')).toBe(true)
    expect(handlesMatch('+14155550199', '+14155550198')).toBe(false)

    expect(isHandleAllowlisted('+14155550199', [])).toBe(false)
    expect(isHandleAllowlisted('+1 (415) 555-0199', ['+14155550199'])).toBe(true)
    expect(handlesMatch('a'.repeat(256) + 'x', 'a'.repeat(256) + 'y')).toBe(false)
    expect(handlesMatch('iMessage;+;chatA', 'iMessage;+;chata')).toBe(false)
    expect(handlesMatch('iMessage;-;iMessage;+;chatA', 'iMessage;+;chatA')).toBe(false)
  })

  it('redacts English & Chinese 2FA/OTP codes and security links without mangling normal numbers', () => {
    const enSms = 'G-482910 is your Google verification code. Valid for 10 minutes.'
    const enClean = sanitizeChannelText(enSms)
    expect(enClean).toContain('[redacted-otp]')
    expect(enClean).not.toContain('482910')
    expect(enClean).toContain('10 minutes')

    const hyphenSms = 'Your Apple login code is 314-926. Never share it.'
    expect(sanitizeChannelText(hyphenSms)).not.toContain('314-926')
    expect(sanitizeChannelText(hyphenSms)).toContain('[redacted-otp]')

    const shortCodeSms = 'Your Stripe code is 778899.'
    expect(sanitizeChannelText(shortCodeSms)).not.toContain('778899')
    expect(sanitizeChannelText(shortCodeSms)).toContain('[redacted-otp]')

    const zhBank = '【招商银行】您正在登录，验证码918273，5分钟内有效。确认链接 https://bank.example/auth/verify?code=abc'
    const zhClean = sanitizeChannelText(zhBank)
    expect(zhClean).not.toContain('918273')
    expect(zhClean).not.toContain('code=abc')
    expect(zhClean).toContain('[redacted-otp]')
    expect(zhClean).toContain('[redacted-security-link]')
    expect(zhClean).toContain('5分钟')

    const normalChat = 'Invoice #482910 for $2500.00 is due on 2026-11-28, call 415-555-0199.'
    expect(sanitizeChannelText(normalChat)).toBe(normalChat)
  })

  it('redacts standalone, split, fullwidth and multiline codes and login links before truncation', () => {
    for (const text of [
      '481209', 'G-481209', '481 209 is your code', 'Your code: 481 209', '验证码：４８１２０９',
      '验证码：48\u200b1209', 'Sign-in code:\n481-209', 'Your access code is #481209',
    ]) {
      expect(sanitizeChannelText(text), text).toContain('[redacted-otp]')
      expect(sanitizeChannelText(text), text).not.toMatch(/481|209|４８１/)
    }
    for (const text of [
      'https://example.test/password/reset/abc', 'https://example.test/login?%74oken=abc',
      'https://example.test/verify/abc', 'https://example.test/auth/callback?session=abc',
    ]) {
      expect(sanitizeChannelText(text)).toBe('[redacted-security-link]')
    }
    expect(sanitizeChannelText('481209 is your verification code', 8)).not.toContain('481209')
  })

  it('filters unlisted chats/messages, suppresses self-echoes & duplicates, and enforces allowlist on send', async () => {
    const db = openTestDb()
    const ch = createChannelAccount(db, {
      kind: 'imessage',
      driver: 'macos_local',
      label: 'Mac iMessage',
      config: { allowlist: ['+14155550101'] },
    })

    const mock = makeMockAdapter(ch.id)
    const manager = createChannelManager({
      db,
      createAdapter: () => mock.adapter,
      platform: 'darwin',
    })
    await manager.startAll()

    // Model-facing listChats exposes ONLY allowlisted 1:1 chats with redacted previews
    await expect(manager.listAllowlistedChats(ch.id, { botId })).rejects.toThrow(/access/i)
    setBotChannelGrants(db, botId, [{ channelId: ch.id, canRead: true, canSend: true }])
    const chats = await manager.listAllowlistedChats(ch.id, { botId })
    expect(chats).toHaveLength(1)
    expect(chats[0]!.handle).toBe('+14155550101')
    expect(chats[0]!.lastMessagePreview).not.toContain('849201')
    expect(chats[0]!.lastMessagePreview).toContain('[redacted-otp]')

    // Operator discovery returns metadata ONLY (no previews) for allowlist setup
    const discovered = await manager.discoverChatsForOperator(ch.id)
    expect(discovered).toHaveLength(2) // 1:1 chats only when allowGroups=false
    expect(discovered[0]!.lastMessagePreview).toBeUndefined()

    // Reading allowlisted chat redacts OTP + security URL
    const readRes = await manager.readAllowlistedMessages(ch.id, '+1 (415) 555-0101', { botId })
    expect(readRes.messages[0]!.text).not.toContain('918273')
    expect(readRes.messages[0]!.text).not.toContain('secret123')
    expect(readRes.messages[0]!.text).toContain('[redacted-otp]')
    expect(readRes.messages[0]!.text).toContain('[redacted-security-link]')

    // Reading unlisted contact is rejected
    const resolve = vi.spyOn(mock.adapter, 'resolveVerifiedTarget')
    await expect(manager.readAllowlistedMessages(ch.id, '+14155559999', { botId })).rejects.toThrow(/allowlist/i)
    expect(resolve).not.toHaveBeenCalled()

    // Inbound listener drops echoes, unlisted contacts, groups, and duplicates; sanitizes allowed
    const received: InboundMessage[] = []
    manager.onInbound((m) => received.push(m))

    mock.emit({
      channelId: ch.id,
      kind: 'imessage',
      chatId: 'iMessage;-;+14155550101',
      senderId: '+14155550101',
      isFromMe: true, // echo!
      isGroup: false,
      text: 'My own reply',
      attachments: [],
      timestamp: 1000,
      externalId: 'echo-1',
    })
    mock.emit({
      channelId: ch.id,
      kind: 'imessage',
      chatId: 'iMessage;-;+14155559999',
      senderId: '+14155559999', // unlisted!
      isFromMe: false,
      isGroup: false,
      text: 'Private message',
      attachments: [],
      timestamp: 1001,
      externalId: 'unlisted-1',
    })
    mock.emit({
      channelId: ch.id,
      kind: 'imessage',
      chatId: 'iMessage;-;+14155550101',
      senderId: '+14155550101',
      isFromMe: false,
      isGroup: false,
      text: 'Your OTP is 554433',
      attachments: [],
      timestamp: 1002,
      externalId: 'ok-1',
    })
    // Replay of ok-1 must be deduplicated
    mock.emit({
      channelId: ch.id,
      kind: 'imessage',
      chatId: 'iMessage;-;+14155550101',
      senderId: '+14155550101',
      isFromMe: false,
      isGroup: false,
      text: 'Your OTP is 554433',
      attachments: [],
      timestamp: 1002,
      externalId: 'ok-1',
    })

    expect(received).toHaveLength(1)
    expect(received[0]!.text).toContain('[redacted-otp]')
    expect(received[0]!.text).not.toContain('554433')

    // prepareSend blocks unlisted recipient, allows allowlisted recipient
    const badPrep = await manager.prepareSend(ch.id, { botId, to: '+14155559999', text: 'hi' })
    expect(badPrep.ok).toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    const okPrep = await manager.prepareSend(ch.id, { botId, to: '+14155550101', text: 'hello' })
    expect(okPrep.ok).toBe(true)

    // Revoking recipient from allowlist before executeSend blocks execution!
    updateChannelAccount(db, ch.id, { config: { allowlist: [] } })
    const blockedExec = await manager.executeSend({
      version: 1,
      kind: 'channel_send',
      channelId: ch.id,
      channelKind: 'imessage',
      channelLabel: ch.label,
      to: '+14155550101',
      chatGuid: 'iMessage;-;+14155550101',
      text: 'hello',
      operationId: 'op-1',
    }, botId)
    expect(blockedExec.status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()

    await manager.stopAll()
    db.close()
  })

  it('requires an explicit group GUID and never authorizes sends to a group', async () => {
    const { db, id, mock, manager, inbound, frozen } = await connectedChannel()
    const chatId = 'iMessage;+;chat12345'
    const group = { ...inbound, chatId, isGroup: true }
    const listener = vi.fn()
    manager.onInbound(listener)
    mock.emit(group)
    mock.emit({ ...group, isGroup: false })
    mock.emit({ ...inbound, channelId: 'wrong-channel' })
    mock.emit({ ...inbound, chatId: 'iMessage;-;+14155559999' })
    expect(listener).not.toHaveBeenCalled()
    expect(db.prepare('SELECT COUNT(*) FROM channel_dedup').pluck().get()).toBe(0)
    updateChannelAccount(db, id, { config: { allowlist: ['chat12345'] } })
    expect(await manager.listAllowlistedChats(id, { botId })).toEqual([])
    updateChannelAccount(db, id, { config: { allowlist: [chatId] } })
    expect(await manager.listAllowlistedChats(id, { botId })).toMatchObject([{ chatId }])
    mock.emit(group)
    mock.emit(group)
    expect(listener).toHaveBeenCalledTimes(1)
    expect((await manager.readAllowlistedMessages(id, chatId, { botId })).messages).toHaveLength(1)
    expect((await manager.prepareSend(id, { botId, to: chatId, text: 'hi' })).ok).toBe(false)
    expect((await manager.executeSend({ ...frozen, to: chatId, chatGuid: chatId }, botId)).status).toBe('failed')
    updateChannelAccount(db, id, { config: { allowGroups: false } })
    await expect(manager.readAllowlistedMessages(id, chatId, { botId })).rejects.toThrow(/allowlist/i)
    expect(mock.sendMock).not.toHaveBeenCalled()
  })

  it('does not disclose unrelated messages, attachment paths or arbitrary fields', async () => {
    const { id, mock, manager, inbound } = await connectedChannel()
    const message = {
      ...inbound, debug: 'private', chatName: 'OTP 765432',
      attachments: [{ filename: '/private/photo.png', id: '/private/photo.png', mimeType: 'image/png', sizeBytes: 99 }],
    }
    const listener = vi.fn()
    manager.onInbound(listener)
    mock.emit(message)
    expect(JSON.stringify(listener.mock.calls)).not.toMatch(/private|765432/)
    mock.adapter.readMessages = async () => [
      message, { ...message, chatId: 'iMessage;-;+14155559999' }, { ...message, senderId: '+14155559999' },
    ]
    const read = await manager.readAllowlistedMessages(id, message.chatId, { botId })
    expect(read.messages).toHaveLength(1)
    expect(read.messages[0]!.attachments).toEqual([{ mimeType: 'image/png', sizeBytes: 99 }])
    expect(JSON.stringify(read)).not.toMatch(/private|765432/)
  })

  it('rechecks the allowlist and per-bot permissions when asynchronous reads and sends resume', async () => {
    const { db, id, mock, manager, frozen } = await connectedChannel()
    const pending = manager.listAllowlistedChats(id, { botId })
    updateChannelAccount(db, id, { config: { allowlist: [] } })
    expect(await pending).toEqual([])
    updateChannelAccount(db, id, { config: { allowlist: [frozen.to] } })
    const originalRead = mock.adapter.readMessages
    mock.adapter.readMessages = async (chatId) => {
      const messages = await originalRead(chatId)
      setBotChannelGrants(db, botId, [])
      return messages
    }
    await expect(manager.readAllowlistedMessages(id, frozen.to, { botId })).rejects.toThrow(/access/i)
    setBotChannelGrants(db, botId, [{ channelId: id, canRead: true, canSend: true }])
    const send = manager.executeSend(frozen, botId)
    setBotChannelGrants(db, botId, [{ channelId: id, canRead: true, canSend: false }])
    expect((await send).status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()
  })

  it('surfaces an OS permission loss detected after connect and blocks further tools', async () => {
    const { manager, mock, id, frozen } = await connectedChannel()
    mock.adapter.status = () => ({
      ok: false, status: 'needs_permission', platformSupported: true,
      permissions: { fullDiskAccess: 'denied', automationMessages: 'unknown' },
    })
    expect(manager.snapshot().channels[0]).toMatchObject({
      status: 'needs_permission', permissions: { fullDiskAccess: 'denied' },
    })
    await expect(manager.listAllowlistedChats(id, { botId })).rejects.toThrow(/access/i)
    expect((await manager.executeSend(frozen, botId)).status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()
  })

  it('refuses unsupported replies, changed targets and replays of a completed send', async () => {
    const { manager, mock, id, frozen, inbound } = await connectedChannel()
    expect((await manager.prepareSend(id, { botId, to: frozen.to, text: 'hi', replyToId: 'm-1' })).ok).toBe(false)
    expect((await manager.executeSend({ ...frozen, chatGuid: 'iMessage;-;+14155559999' }, botId)).status).toBe('failed')
    vi.spyOn(mock.adapter, 'resolveVerifiedTarget').mockResolvedValueOnce({
      chatGuid: 'iMessage;-;+14155559999', handle: '+14155559999', displayName: 'Bob', isGroup: false,
    })
    expect((await manager.executeSend(frozen, botId)).status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()
    mock.sendMock.mockResolvedValueOnce({ status: 'succeeded', summary: 'sent', externalId: 'out-1' })
    const listener = vi.fn()
    manager.onInbound(listener)
    expect((await manager.executeSend(frozen, botId)).status).toBe('succeeded')
    mock.emit({ ...inbound, externalId: 'out-1' })
    expect(listener).not.toHaveBeenCalled()
    expect((await manager.executeSend(frozen, botId)).status).toBe('failed')
    expect(mock.sendMock).toHaveBeenCalledTimes(1)
  })

  it('distinguishes preflight failure from unknown delivery, without retrying or exposing driver errors', async () => {
    const { manager, mock, frozen } = await connectedChannel()
    vi.useFakeTimers()
    vi.spyOn(mock.adapter, 'resolveVerifiedTarget').mockImplementationOnce(() => new Promise(() => {}))
    const preflight = manager.executeSend(frozen, botId)
    await vi.advanceTimersByTimeAsync(101)
    expect((await preflight).status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()
    mock.sendMock.mockImplementationOnce(() => new Promise(() => {}))
    const send = manager.executeSend(frozen, botId)
    await vi.advanceTimersByTimeAsync(101)
    expect((await send).status).toBe('uncertain')
    expect((await manager.executeSend(frozen, botId)).status).toBe('failed')
    expect(mock.sendMock).toHaveBeenCalledTimes(1)
    mock.sendMock.mockImplementationOnce(() => { throw new Error('private message body') })
    const result = await manager.executeSend({ ...frozen, operationId: 'op-2' }, botId)
    expect(result.status).toBe('uncertain')
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('shares connection attempts and prevents late startup from reactivating a stopped adapter', async () => {
    const db = openTestDb()
    const first = createChannelAccount(db, { id: 'a', kind: 'imessage', driver: 'macos_local', now: 1 })
    createChannelAccount(db, { id: 'b', kind: 'imessage', driver: 'macos_local', now: 2 })
    const { adapter } = makeMockAdapter(first.id)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const connect = vi.spyOn(adapter, 'connect').mockImplementation(async () => { await gate; return adapter.status() })
    const disconnect = vi.spyOn(adapter, 'disconnect')
    const createAdapter = vi.fn(() => adapter)
    const manager = createChannelManager({ db, createAdapter })
    const start = manager.startAll()
    const duplicate = manager.ensureAdapter(first.id)
    const stop = manager.stopAll()
    release()
    await Promise.all([start, duplicate, stop])
    expect(createAdapter).toHaveBeenCalledOnce()
    expect(connect).toHaveBeenCalledOnce()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(manager.getHealth(first.id)).toBeUndefined()
    expect(manager.snapshot().channels[0]!.status).toBe('disconnected')
    expect(await manager.testChannel(first.id)).toBeNull()
    db.close()
  })
})
