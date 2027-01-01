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
      service TEXT NOT NULL DEFAULT 'iMessage',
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
    CREATE TABLE chat_handle_join (
      chat_id INTEGER NOT NULL,
      handle_id INTEGER NOT NULL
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
  chatDb.exec('INSERT INTO chat_handle_join VALUES (1,1), (2,1), (2,2)')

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

function setupAdapter() {
  const chatDbPath = createFixtureChatDb()
  const writer = new Database(chatDbPath)
  const db = openDb(':memory:')
  const ch = createChannelAccount(db, {
    kind: 'imessage', driver: 'macos_local', config: { allowlist: ['+14155550101', 'iMessage;+;chat999'], allowGroups: true },
  })
  const exec = vi.fn<ExecFileFn>(async () => ({ stdout: 'sent:chat\n', stderr: '' }))
  const adapter = createImessageAdapter({
    db, channelId: ch.id, chatDbPath, platform: 'darwin', execFileImpl: exec, watchImpl: null, pollIntervalMs: 30,
  })
  return {
    db, writer, adapter, exec,
    cursor: () => getChannelAccount(db, ch.id)?.cursor.lastRowId,
    async close() { await adapter.disconnect(); writer.close(); db.close() },
  }
}

const direct = { to: '+14155550101', chatGuid: 'iMessage;-;+14155550101', text: 'Review this' }

describe('iMessage typedstream decoder & macOS local driver', () => {
  it('decodes short ASCII, >128-byte UTF-8, and handles corrupt buffers gracefully', () => {
    expect(decodeTypedStreamString(makeTypedStreamBlob('Hello Ventura'))).toBe('Hello Ventura')
    const longText = '中文测试消息🚀'.repeat(30)
    expect(Buffer.byteLength(longText, 'utf8')).toBeGreaterThan(255)
    expect(decodeTypedStreamString(makeTypedStreamBlob(longText))).toBe(longText)
    expect(decodeTypedStreamString(Buffer.from('not-a-typedstream'))).toBeNull()
    expect(decodeTypedStreamString(Buffer.from('NSString\x01+\xff'))).toBeNull()
    expect(decodeTypedStreamString(Buffer.from('NSString\x01+\x03abc'))).toBeNull()
    const invalid = makeTypedStreamBlob('abc')
    invalid[invalid.indexOf('abc')] = 0xff
    expect(decodeTypedStreamString(invalid)).toBeNull()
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

    await vi.waitFor(() => expect(received).toHaveLength(1))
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
    expect(execCalls[0]!.file).toBe('/usr/bin/osascript')
    expect(execCalls[0]!.args).toEqual([
      '-e',
      IMESSAGE_SEND_APPLESCRIPT,
      '--',
      'iMessage;-;+14155550101',
      hostileText,
    ])
    expect(IMESSAGE_SEND_APPLESCRIPT.match(/send msgText/g)).toHaveLength(1)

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

  it('rejects mismatched, ambiguous and stale recipients before launching the sender', async () => {
    const { writer, adapter, exec, close } = setupAdapter()
    try {
      writer.exec(`
        INSERT INTO chat VALUES
          (3,'SMS;-;+14155550101',45,'+14155550101','SMS',''),
          (4,'iMessage;-;bob@icloud.com',45,'bob@icloud.com','iMessage',''),
          (5,'iMessage;-;+14155550000',43,'+14155550000','iMessage',''),
          (6,'iMessage;-;+14155551111',45,'+14155551111','iMessage','');
        INSERT INTO chat_handle_join VALUES (3,1),(4,2),(5,1),(6,1);
      `)
      expect(await adapter.resolveVerifiedTarget('SMS;-;+14155550101')).toBeNull()
      expect(await adapter.resolveVerifiedTarget('BOB@icloud.com')).toMatchObject({ handle: 'bob@icloud.com' })
      expect(await adapter.resolveVerifiedTarget('+1 (415) 555-0101')).toMatchObject({ chatGuid: direct.chatGuid })
      expect(await adapter.resolveVerifiedTarget('iMessage;-;+14155550000')).toBeNull()
      expect(await adapter.resolveVerifiedTarget('+14155551111')).toBeNull()
      expect(await adapter.resolveVerifiedTarget('iMessage;+;chat999', { allowGroups: true })).toMatchObject({ isGroup: true })
      expect(await adapter.resolveVerifiedTarget('chat999', { allowGroups: true })).toBeNull()
      for (const input of [
        { ...direct, to: 'bob@icloud.com' },
        { ...direct, chatGuid: 'SMS;-;+14155550101' },
        { ...direct, chatGuid: 'iMessage;+;chat999' },
        { ...direct, chatGuid: 'iMessage;-;bob@icloud.com', to: 'bob@icloud.com' },
        { ...direct, text: 'hello\0hidden' },
        { ...direct, text: 'a'.repeat(8_001) },
        { ...direct, replyToId: 'msg-id' },
      ]) expect((await adapter.sendMessage(input)).status).toBe('failed')
      writer.exec('INSERT INTO chat_handle_join VALUES (1,2)')
      expect(await adapter.resolveVerifiedTarget(direct.to)).toBeNull()
      expect((await adapter.sendMessage(direct)).status).toBe('failed')
      writer.exec('DELETE FROM chat_handle_join WHERE chat_id = 1 AND handle_id = 1')
      expect((await adapter.sendMessage(direct)).status).toBe('failed')
      writer.exec(`
        UPDATE chat_handle_join SET handle_id = 1 WHERE chat_id = 1;
        INSERT INTO handle (ROWID, id) VALUES (3, '14155550101');
        INSERT INTO chat VALUES (7,'iMessage;-;14155550101',45,'14155550101','iMessage','');
        INSERT INTO chat_handle_join VALUES (7,3);
      `)
      expect(await adapter.resolveVerifiedTarget(direct.to)).toBeNull()
      expect((await adapter.sendMessage(direct)).status).toBe('failed')
      expect(exec).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('keeps mixed services and mismatched senders out of history, previews and inbound events', async () => {
    const { writer, adapter, cursor, close } = setupAdapter()
    const received: InboundMessage[] = []
    adapter.onMessage((m) => received.push(m))
    try {
      await adapter.connect()
      writer.exec(`
        INSERT INTO message (ROWID,guid,text,service,handle_id,date,is_from_me) VALUES
          (4,'wrong-service','SMS text','SMS',1,900000000,0),
          (5,'wrong-sender','Another person','iMessage',2,900000001,0),
          (6,'no-sender','Missing participant','iMessage',0,900000002,0),
          (7,'self','My own text','iMessage',0,900000003,1),
          (8,'real','Verification code: 123456','iMessage',1,900000004,0);
        INSERT INTO chat_message_join VALUES (1,4),(1,5),(1,6),(1,7),(1,8);
      `)
      await vi.waitFor(() => expect(cursor()).toBe(8))
      expect(received.map((m) => m.externalId)).toEqual(['real'])
      const history = await adapter.readMessages(direct.chatGuid)
      expect(history.map((m) => m.externalId)).toEqual(['msg-plain-1', 'msg-blob-2', 'self', 'real'])
      const older = await adapter.readMessages(direct.chatGuid, { beforeTimestamp: appleDateToUnixMs(900000003), limit: 1 })
      expect(older.map((m) => m.externalId)).toEqual(['msg-blob-2'])
      const preview = (await adapter.listChats())[0]?.lastMessagePreview
      expect(preview).toContain('[redacted-otp]')
      expect(preview).not.toContain('123456')
      writer.prepare('UPDATE message SET text = ? WHERE ROWID = 8').run('a'.repeat(218) + ' Verification code: 123456')
      expect((await adapter.listChats())[0]?.lastMessagePreview).not.toContain('123')
      writer.exec('INSERT INTO chat_message_join VALUES (2,8)')
      expect((await adapter.readMessages(direct.chatGuid)).some((m) => m.externalId === 'real')).toBe(false)
      writer.exec('INSERT INTO chat_handle_join VALUES (1,2)')
      expect(await adapter.listChats()).toEqual([])
      expect(await adapter.readMessages(direct.chatGuid)).toEqual([])
    } finally {
      await close()
    }
  })

  it('catches up more than one page without skipping or replaying inbound messages', async () => {
    const { adapter, writer, cursor, exec, close } = setupAdapter()
    const received: string[] = []
    adapter.onMessage((m) => received.push(m.externalId))
    try {
      await adapter.connect()
      await adapter.disconnect()
      writer.exec(`
        WITH RECURSIVE ids(i) AS (VALUES(4) UNION ALL SELECT i+1 FROM ids WHERE i < 106)
          INSERT INTO message (ROWID,guid,text,handle_id,date)
          SELECT i, 'offline-' || i, 'Received', 1, 900000000+i FROM ids;
        INSERT INTO chat_message_join SELECT 1, ROWID FROM message WHERE ROWID >= 4;
        UPDATE message SET is_from_me = 1 WHERE ROWID = 106;
      `)
      await adapter.connect()
      expect(cursor()).toBe(103)
      await vi.waitFor(() => expect(cursor()).toBe(106))
      await adapter.connect()
      expect(received).toEqual(Array.from({ length: 102 }, (_, i) => `offline-${i + 4}`))
      expect(exec).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('reports unknown outcomes without echoing arguments or making a second attempt', async () => {
    const { adapter, exec, close } = setupAdapter()
    try {
      exec.mockRejectedValueOnce(new Error('osascript timed out: ' + direct.text))
      const result = await adapter.sendMessage(direct)
      expect(result.status).toBe('uncertain')
      expect(JSON.stringify(result)).not.toContain(direct.text)
      expect(exec).toHaveBeenCalledTimes(1)
      exec.mockResolvedValueOnce({ stdout: '', stderr: '' })
      expect((await adapter.sendMessage(direct)).status).toBe('uncertain')
      exec.mockRejectedValueOnce(new Error('Not authorized to send Apple events (-1743)'))
      expect((await adapter.sendMessage(direct)).status).toBe('failed')
      expect(adapter.status().permissions?.automationMessages).toBe('denied')
    } finally {
      await close()
    }
  })

  it('does not probe Automation when the database cannot be read or has an unsupported schema', async () => {
    const { writer, adapter, exec, close } = setupAdapter()
    try {
      writer.exec('DROP TABLE chat_handle_join')
      const health = await adapter.healthCheck({ probeAutomation: true })
      expect(health.status).toBe('error')
      expect(exec).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('resumes at the last cursor, rebases after history resets, and does not revive a disconnected watcher', async () => {
    const { writer, adapter, cursor, close } = setupAdapter()
    const received: string[] = []
    adapter.onMessage((m) => received.push(m.externalId))
    try {
      const pending = adapter.connect()
      await adapter.disconnect()
      await pending
      expect(cursor()).toBeUndefined()
      await adapter.connect()
      await adapter.disconnect()
      writer.exec(`
        INSERT INTO message (ROWID,guid,text,handle_id,date) VALUES (4,'offline','offline',1,900000000);
        INSERT INTO chat_message_join VALUES (1,4);
      `)
      await adapter.connect()
      expect(received).toEqual(['offline'])
      await adapter.disconnect()
      writer.exec('DELETE FROM message WHERE ROWID > 1; DELETE FROM chat_message_join WHERE message_id > 1')
      await adapter.connect()
      expect(cursor()).toBe(1)
      writer.exec(`
        INSERT INTO message (ROWID,guid,text,handle_id,date) VALUES (2,'fresh','fresh',1,900000001);
        INSERT INTO chat_message_join VALUES (1,2);
      `)
      await vi.waitFor(() => expect(received).toEqual(['offline', 'fresh']))
    } finally {
      await close()
    }
  })

  it('reports needs_permission when chat.db is missing or unreadable and unsupported on non-macOS', async () => {
    const db = openDb(':memory:')
    const ch = createChannelAccount(db, { kind: 'imessage', driver: 'macos_local' })

    const missingAdapter = createImessageAdapter({
      db,
      channelId: ch.id,
      chatDbPath: '/nonexistent/path/to/chat.db',
      platform: 'darwin',
      execFileImpl: async () => { throw new Error('Unexpected Automation probe') },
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
