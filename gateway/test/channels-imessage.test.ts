import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDb } from '../src/db.js'
import {
  appleDateToUnixMs,
  createImessageAdapter,
  IMESSAGE_SEND_APPLESCRIPT,
  type ExecFileFn,
} from '../src/channels/imessage.js'
import { decodeTypedStreamString, extractImessageText } from '../src/channels/imessage-typedstream.js'
import { createChannelAccount, getChannelAccount } from '../src/channels/store.js'
import type { InboundMessage } from '../src/channels/types.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Builds a synthetic macOS Ventura+ `NSArchiver` `typedstream` `attributedBody` blob for tests. */
function makeTypedStreamBlob(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const header = Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+', 'latin1')
  let lenBuf: Buffer
  if (payload.length < 0x80) {
    lenBuf = Buffer.from([payload.length])
  } else if (payload.length <= 0xffff) {
    lenBuf = Buffer.alloc(3)
    lenBuf[0] = 0x81
    lenBuf.writeUInt16LE(payload.length, 1)
  } else {
    lenBuf = Buffer.alloc(5)
    lenBuf[0] = 0x82
    lenBuf.writeUInt32LE(payload.length, 1)
  }
  const trailer = Buffer.from('\x86\x84\x02iI\x01\x05\x92\x84\x84\x84\x0cNSDictionary\x00\x94', 'latin1')
  return Buffer.concat([header, lenBuf, payload, trailer])
}

function createFixtureChatDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-imsg-'))
  tempDirs.push(dir)
  const chatDbPath = join(dir, 'chat.db')
  const chatDb = new Database(chatDbPath)
  chatDb.exec(`
    CREATE TABLE handle (
      ROWID INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      service TEXT NOT NULL DEFAULT 'iMessage'
    );
    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY,
      guid TEXT UNIQUE NOT NULL,
      style INTEGER NOT NULL DEFAULT 45,
      chat_identifier TEXT NOT NULL,
      service_name TEXT NOT NULL DEFAULT 'iMessage',
      display_name TEXT DEFAULT ''
    );
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY,
      guid TEXT UNIQUE NOT NULL,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER DEFAULT 0,
      date INTEGER NOT NULL,
      is_from_me INTEGER NOT NULL DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0
    );
    CREATE TABLE chat_message_join (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL
    );
    CREATE TABLE attachment (
      ROWID INTEGER PRIMARY KEY,
      guid TEXT,
      transfer_name TEXT,
      mime_type TEXT,
      total_bytes INTEGER
    );
    CREATE TABLE message_attachment_join (
      message_id INTEGER NOT NULL,
      attachment_id INTEGER NOT NULL
    );
  `)

  const ns2026 = (Date.UTC(2026, 10, 26, 12, 0, 0) - 978_307_200_000) * 1_000_000

  chatDb.prepare(`INSERT INTO handle (ROWID, id, service) VALUES (1, '+14155550101', 'iMessage')`).run()
  chatDb.prepare(`INSERT INTO handle (ROWID, id, service) VALUES (2, 'bob@icloud.com', 'iMessage')`).run()
  chatDb.prepare(
    `INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name, display_name)
     VALUES (1, 'iMessage;-;+14155550101', 45, '+14155550101', 'iMessage', '')`,
  ).run()
  chatDb.prepare(
    `INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name, display_name)
     VALUES (2, 'iMessage;+;chat999', 43, 'chat999', 'iMessage', 'Family Group')`,
  ).run()

  // Row 1: plain text message
  chatDb.prepare(
    `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, date, is_from_me)
     VALUES (1, 'msg-plain-1', 'Hey from plain text', NULL, 1, ?, 0)`,
  ).run(ns2026)
  chatDb.prepare(`INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 1)`).run()

  // Row 2: macOS Ventura+ attributedBody-only message (text is NULL) with Chinese UTF-8 > 128 bytes
  const longZh = '你好，这是 macOS Ventura+ 的 attributedBody 二进制流测试消息。'.repeat(4)
  chatDb.prepare(
    `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, date, is_from_me)
     VALUES (2, 'msg-blob-2', NULL, ?, 1, ?, 0)`,
  ).run(makeTypedStreamBlob(longZh), ns2026 + 5_000_000_000)
  chatDb.prepare(`INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 2)`).run()

  // Row 3: tapback reaction (must be ignored)
  chatDb.prepare(
    `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, date, is_from_me, associated_message_type)
     VALUES (3, 'msg-tapback-3', 'Liked "Hey"', NULL, 1, ?, 0, 2000)`,
  ).run(ns2026 + 6_000_000_000)
  chatDb.prepare(`INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 3)`).run()

  chatDb.close()
  return chatDbPath
}

describe('iMessage typedstream decoder & macOS local driver', () => {
  it('decodes short ASCII, >128-byte UTF-8, and handles corrupt buffers gracefully', () => {
    expect(decodeTypedStreamString(makeTypedStreamBlob('Hello Ventura'))).toBe('Hello Ventura')
    const longText = '中文测试消息🚀'.repeat(30)
    expect(Buffer.byteLength(longText, 'utf8')).toBeGreaterThan(255)
    expect(decodeTypedStreamString(makeTypedStreamBlob(longText))).toBe(longText)
    expect(decodeTypedStreamString(Buffer.from('not-a-typedstream'))).toBeNull()
    expect(decodeTypedStreamString(Buffer.from('NSString\x01+\xff'))).toBeNull()
    expect(extractImessageText('\uFFFC', makeTypedStreamBlob('Fallback body'))).toBe('Fallback body')
  })

  it('converts both nanosecond and second Apple CoreData timestamps', () => {
    const target = Date.UTC(2026, 10, 26, 12, 0, 0)
    const sec = Math.floor((target - 978_307_200_000) / 1000)
    expect(appleDateToUnixMs(sec * 1_000_000_000)).toBe(target)
    expect(appleDateToUnixMs(sec)).toBe(target)
  })

  it('reads chats + attributedBody messages read-only, advances cursor across new inserts, and sends via positional argv', async () => {
    const chatDbPath = createFixtureChatDb()
    const db = openDb(':memory:')
    const ch = createChannelAccount(db, {
      kind: 'imessage',
      driver: 'macos_local',
      config: { allowlist: ['+14155550101'] },
    })

    const execCalls: { file: string; args: readonly string[] }[] = []
    const execFileImpl: ExecFileFn = vi.fn(async (file, args) => {
      execCalls.push({ file, args })
      return { stdout: 'sent:chat', stderr: '' }
    })

    const adapter = createImessageAdapter({
      db,
      channelId: ch.id,
      chatDbPath,
      platform: 'darwin',
      execFileImpl,
      watchImpl: null,
      pollIntervalMs: 50,
    })

    const received: InboundMessage[] = []
    adapter.onMessage((m) => received.push(m))

    const health = await adapter.connect()
    expect(health.ok).toBe(true)
    expect(health.permissions?.fullDiskAccess).toBe('granted')

    // Initial connect initializes cursor to existing max ROWID without replaying old history
    expect(received).toHaveLength(0)
    expect(getChannelAccount(db, ch.id)?.cursor.lastRowId).toBe(3)

    // listChats excludes groups by default
    const chats = await adapter.listChats()
    expect(chats).toHaveLength(1)
    expect(chats[0]!.handle).toBe('+14155550101')
    expect(chats[0]!.lastMessagePreview).toContain('attributedBody')

    // readMessages returns chronological plain + decoded attributedBody messages, skipping tapbacks
    const msgs = await adapter.readMessages('iMessage;-;+14155550101')
    expect(msgs).toHaveLength(2)
    expect(msgs[0]!.text).toBe('Hey from plain text')
    expect(msgs[1]!.text).toContain('attributedBody 二进制流测试消息')

    // Append a new message into chat.db and verify poll picks it up & advances cursor
    const writer = new Database(chatDbPath)
    const nsNew = (Date.UTC(2026, 10, 26, 12, 5, 0) - 978_307_200_000) * 1_000_000
    writer.prepare(
      `INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, date, is_from_me)
       VALUES (4, 'msg-live-4', NULL, ?, 1, ?, 0)`,
    ).run(makeTypedStreamBlob('Live incoming update'), nsNew)
    writer.prepare(`INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 4)`).run()
    writer.close()

    await new Promise((r) => setTimeout(r, 120))
    expect(received).toHaveLength(1)
    expect(received[0]!.text).toBe('Live incoming update')
    expect(getChannelAccount(db, ch.id)?.cursor.lastRowId).toBe(4)

    // Sending with injection-like characters passes everything via positional argv, never interpolated into script
    const hostileText = 'Hi "Bob" \\ $(rm -rf /) `whoami` & echo pwned'
    const sendRes = await adapter.sendMessage({
      to: '+14155550101',
      text: hostileText,
    })
    expect(sendRes.status).toBe('succeeded')
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0]!.file).toBe('osascript')
    expect(execCalls[0]!.args).toEqual([
      '-e',
      IMESSAGE_SEND_APPLESCRIPT,
      '--',
      'iMessage;-;+14155550101',
      '+14155550101',
      hostileText,
    ])

    // Probe automation denied maps cleanly to needs_permission
    const deniedAdapter = createImessageAdapter({
      db,
      channelId: ch.id,
      chatDbPath,
      platform: 'darwin',
      execFileImpl: async () => {
        throw new Error('execution error: Not authorized to send Apple events to Messages. (-1743)')
      },
      watchImpl: null,
    })
    const probeRes = await deniedAdapter.healthCheck({ probeAutomation: true })
    expect(probeRes.ok).toBe(false)
    expect(probeRes.status).toBe('needs_permission')
    expect(probeRes.permissions?.fullDiskAccess).toBe('granted')
    expect(probeRes.permissions?.automationMessages).toBe('denied')

    await adapter.disconnect()
    db.close()
  })

  it('reports needs_permission when chat.db is missing or unreadable and unsupported on non-macOS', async () => {
    const db = openDb(':memory:')
    const ch = createChannelAccount(db, { kind: 'imessage', driver: 'macos_local' })

    const missingAdapter = createImessageAdapter({
      db,
      channelId: ch.id,
      chatDbPath: '/nonexistent/path/to/chat.db',
      platform: 'darwin',
      watchImpl: null,
    })
    const missingHealth = await missingAdapter.healthCheck()
    expect(missingHealth.ok).toBe(false)
    expect(missingHealth.status).toBe('needs_permission')
    expect(missingHealth.permissions?.fullDiskAccess).toBe('denied')

    const linuxAdapter = createImessageAdapter({
      db,
      channelId: ch.id,
      platform: 'linux',
      watchImpl: null,
    })
    const linuxHealth = await linuxAdapter.healthCheck()
    expect(linuxHealth.ok).toBe(false)
    expect(linuxHealth.platformSupported).toBe(false)
    db.close()
  })
})
