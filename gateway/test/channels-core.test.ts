import { describe, expect, it, vi } from 'vitest'
import { openDb, schemaVersion, SCHEMA_VERSION } from '../src/db.js'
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
import type { ChannelAdapter, InboundMessage } from '../src/channels/types.js'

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

describe('channels core: schema v26, allowlists, sanitization & manager', () => {
  it('migrates cleanly to schema v29 with zero-default bot_channels and cascade delete', () => {
    const db = openDb(':memory:')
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

  it('filters unlisted chats/messages, suppresses self-echoes & duplicates, and enforces allowlist on send', async () => {
    const db = openDb(':memory:')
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
    const chats = await manager.listAllowlistedChats(ch.id)
    expect(chats).toHaveLength(1)
    expect(chats[0]!.handle).toBe('+14155550101')
    expect(chats[0]!.lastMessagePreview).not.toContain('849201')
    expect(chats[0]!.lastMessagePreview).toContain('[redacted-otp]')

    // Operator discovery returns metadata ONLY (no previews) for allowlist setup
    const discovered = await manager.discoverChatsForOperator(ch.id)
    expect(discovered).toHaveLength(2) // 1:1 chats only when allowGroups=false
    expect(discovered[0]!.lastMessagePreview).toBeUndefined()

    // Reading allowlisted chat redacts OTP + security URL
    const readRes = await manager.readAllowlistedMessages(ch.id, '+1 (415) 555-0101')
    expect(readRes.messages[0]!.text).not.toContain('918273')
    expect(readRes.messages[0]!.text).not.toContain('secret123')
    expect(readRes.messages[0]!.text).toContain('[redacted-otp]')
    expect(readRes.messages[0]!.text).toContain('[redacted-security-link]')

    // Reading unlisted contact is rejected
    await expect(manager.readAllowlistedMessages(ch.id, '+14155559999')).rejects.toThrow(/allowlist/i)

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
    const badPrep = await manager.prepareSend(ch.id, { to: '+14155559999', text: 'hi' })
    expect(badPrep.ok).toBe(false)
    const okPrep = await manager.prepareSend(ch.id, { to: '+14155550101', text: 'hello' })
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
    })
    expect(blockedExec.status).toBe('failed')
    expect(mock.sendMock).not.toHaveBeenCalled()

    await manager.stopAll()
    db.close()
  })
})
