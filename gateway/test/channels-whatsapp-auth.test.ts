import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { clearWhatsAppAuth, openWhatsAppAuth } from '../src/channels/whatsapp-auth.js'

const id = 'ch-whatsapp-fixture'

function fixture() {
  const data = mkdtempSync(join(tmpdir(), 'osb-whatsapp-auth-'))
  const root = join(data, 'channels')
  const dir = join(root, 'whatsapp-auth', id)
  const keyDir = join(root, 'whatsapp-keys', id)
  const file = join(dir, 'state.enc')
  const key = join(keyDir, 'device.key')
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  return { data, root, dir, keyDir, file, key }
}

describe('WhatsApp linked-device authentication storage', () => {
  it('round-trips credentials and Signal batches using protected, separate files', async () => {
    const { data, root, dir, keyDir, file, key } = fixture()
    const session = await openWhatsAppAuth(data, id)
    const testBytes = Buffer.from('fixture-binary')
    const unusual = '../../../path:with/separators'
    const marker = 'sample display name'
    await Promise.all([
      session.saveCreds({ registered: true, me: { id: 'fixture@s.whatsapp.net', name: marker } }),
      session.state.keys.set({
        session: { [unusual]: testBytes },
        'app-state-sync-key': { 'sync/key': { keyData: testBytes } },
      }),
      session.state.keys.set({ 'lid-mapping': { opaque: 'fixture-lid' } }),
    ])
    const initial = readFileSync(file)
    expect(initial.includes(marker)).toBe(false)
    expect(initial.includes(testBytes.toString('base64'))).toBe(false)
    expect(initial.includes(unusual)).toBe(false)
    expect(initial.includes(session.state.creds.advSecretKey)).toBe(false)
    await session.saveCreds()
    expect(initial.equals(readFileSync(file))).toBe(false)
    expect(readdirSync(dir)).toEqual(['state.enc'])
    expect(readdirSync(keyDir)).toEqual(['device.key'])
    if (process.platform !== 'win32') {
      for (const path of [root, join(root, 'whatsapp-auth'), dir, join(root, 'whatsapp-keys'), keyDir]) {
        expect(statSync(path).mode & 0o777).toBe(0o700)
      }
      for (const path of [file, key]) expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    await session.close()
    const reopened = await openWhatsAppAuth(data, id)
    expect(reopened.state.creds.me?.name).toBe(marker)
    expect(reopened.state.creds.registered).toBe(true)
    expect(Buffer.isBuffer(reopened.state.creds.noiseKey.private)).toBe(true)
    expect(Buffer.from(reopened.state.creds.noiseKey.private).equals(session.state.creds.noiseKey.private)).toBe(true)
    expect((await reopened.state.keys.get('session', [unusual]))[unusual]).toEqual(testBytes)
    expect((await reopened.state.keys.get('app-state-sync-key', ['sync/key']))['sync/key']?.keyData).toEqual(testBytes)
    expect((await reopened.state.keys.get('lid-mapping', ['opaque'])).opaque).toBe('fixture-lid')
    await reopened.state.keys.set({ session: { [unusual]: null } })
    await reopened.close()
    const restored = await openWhatsAppAuth(data, id)
    expect(await restored.state.keys.get('session', [unusual])).toEqual({})
    await restored.clear()
  })

  it('invalidates old callbacks on logout, including before open completes and after re-pairing', async () => {
    const { data, dir, keyDir } = fixture()
    const opening = openWhatsAppAuth(data, id)
    await clearWhatsAppAuth(data, id)
    await expect(opening).rejects.toThrow()
    const old = await openWhatsAppAuth(data, id)
    await expect(openWhatsAppAuth(data, id)).rejects.toThrow(/already open/i)
    await old.clear()
    await old.saveCreds({ registered: true })
    await old.state.keys.set({ 'lid-mapping': { late: 'discard' } })
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(keyDir)).toBe(false)
    const fresh = await openWhatsAppAuth(data, id)
    await old.saveCreds({ registered: true })
    await old.clear()
    await fresh.close()
    const check = await openWhatsAppAuth(data, id)
    expect(check.state.creds.registered).toBe(false)
    expect(await check.state.keys.get('lid-mapping', ['late'])).toEqual({})
    await check.close()
    await clearWhatsAppAuth(data, id)
    await clearWhatsAppAuth(data, id)
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(keyDir)).toBe(false)
  })

  it('lets Baileys enumerate and delete persisted message records when a chat is cleared', async () => {
    const { data } = fixture()
    const session = await openWhatsAppAuth(data, id)
    const record = 'chat:fixture::message'
    await session.state.keys.set({
      'message-secret': { [record]: { secret: Buffer.alloc(32) } },
      session: { [record]: Buffer.from('unrelated') },
    })
    await session.close()
    const next = await openWhatsAppAuth(data, id)
    const ids = []
    for await (const name of next.state.keys.listIds!('message-secret')) ids.push(name)
    expect(ids).toEqual([record])
    await next.state.keys.set({ 'message-secret': { [record]: null } })
    await next.close()
    const check = await openWhatsAppAuth(data, id)
    expect(await check.state.keys.get('message-secret', [record])).toEqual({})
    expect((await check.state.keys.get('session', [record]))[record]).toEqual(Buffer.from('unrelated'))
    await check.clear()
  })

  it('rejects tampering, cross-channel copies and missing keys without silently replacing credentials', async () => {
    const { data, root, file, key } = fixture()
    const first = await openWhatsAppAuth(data, id)
    await first.close()
    const second = await openWhatsAppAuth(data, 'second')
    await second.close()
    copyFileSync(file, join(root, 'whatsapp-auth', 'second', 'state.enc'))
    copyFileSync(key, join(root, 'whatsapp-keys', 'second', 'device.key'))
    await expect(openWhatsAppAuth(data, 'second')).rejects.toThrow(/open WhatsApp/)
    await clearWhatsAppAuth(data, 'second')
    const bytes = readFileSync(file)
    bytes[bytes.length - 1] ^= 1
    writeFileSync(file, bytes)
    await expect(openWhatsAppAuth(data, id)).rejects.toThrow(/open WhatsApp/)
    expect(bytes.equals(readFileSync(file))).toBe(true)
    unlinkSync(key)
    await expect(openWhatsAppAuth(data, id)).rejects.toThrow(/open WhatsApp/)
    expect(existsSync(key)).toBe(false)
    await clearWhatsAppAuth(data, id)
  })

  it('rejects traversal, reserved path components and directory symlinks on open and logout', async () => {
    const { data, root } = fixture()
    for (const invalid of ['..', '../escape', '..\\escape', 'a/b', 'CON', 'com1', 'a:b', '']) {
      await expect(openWhatsAppAuth(data, invalid)).rejects.toThrow()
      await expect(clearWhatsAppAuth(data, invalid)).rejects.toThrow()
    }
    const other = join(data, 'other')
    mkdirSync(other)
    symlinkSync(other, root, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(openWhatsAppAuth(data, id)).rejects.toThrow()
    await expect(clearWhatsAppAuth(data, id)).rejects.toThrow()
    expect(readdirSync(other)).toEqual([])
  })

  it('stops the writer on a replaced file, keeping the last committed state and reporting once', async () => {
    const { data, file } = fixture()
    const onError = vi.fn()
    const session = await openWhatsAppAuth(data, id, onError)
    const original = readFileSync(file)
    const other = join(data, 'other')
    linkSync(file, other)
    await expect(session.state.keys.set({ 'lid-mapping': { update: 'failed' } })).rejects.toThrow(/save WhatsApp/)
    expect(onError).toHaveBeenCalledOnce()
    unlinkSync(other)
    await session.saveCreds({ registered: true })
    expect(original.equals(readFileSync(file))).toBe(true)
    const restored = await openWhatsAppAuth(data, id)
    expect(await restored.state.keys.get('lid-mapping', ['update'])).toEqual({})
    await restored.clear()
  })

  it('never writes through a directory replaced by a symlink during a session', async () => {
    const { data, dir } = fixture()
    const session = await openWhatsAppAuth(data, id)
    const other = join(data, 'other')
    mkdirSync(other)
    renameSync(dir, join(data, 'original'))
    symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(session.saveCreds({ registered: true })).rejects.toThrow(/save WhatsApp/)
    await expect(clearWhatsAppAuth(data, id)).rejects.toThrow()
    expect(readdirSync(other)).toEqual([])
  })
})
