import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '@whiskeysockets/baileys'
import { restrictToOwner } from '../auth.js'

export type WhatsAppAuthSession = {
  state: AuthenticationState
  saveCreds(update?: Partial<AuthenticationCreds>): Promise<void>
  close(): Promise<void>
  clear(): Promise<void>
}

const KEY_FILE = 'device.key'
const STATE_FILE = 'state.enc'
const TEMP_FILE = /^\.(device\.key|state\.enc)\.[a-f0-9-]+\.tmp$/
const writers = new Map<string, () => void>()

function accountPaths(dataDir: string, channelId: string) {
  if (!dataDir.trim() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(channelId)
    || /^(con|aux|prn|nul|com[1-9]|lpt[1-9])$/i.test(channelId)) {
    throw new Error('Invalid WhatsApp account path.')
  }
  const root = resolve(dataDir)
  return {
    root,
    dir: join(root, 'channels', 'whatsapp-auth', channelId),
    keyDir: join(root, 'channels', 'whatsapp-keys', channelId),
  }
}

function checkDirectory(root: string, channelId: string, area: 'whatsapp-auth' | 'whatsapp-keys', create: boolean): boolean {
  let path = root
  for (const part of ['', 'channels', area, channelId]) {
    path = join(path, part)
    let stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) {
      if (!create) return false
      mkdirSync(path, { mode: 0o700, recursive: !part })
      stat = lstatSync(path)
    }
    if (!stat.isDirectory()) throw new Error('Unsafe WhatsApp authentication directory.')
    if (part && create) {
      if (process.platform === 'win32') restrictToOwner(path)
      else if ((stat.mode & 0o777) !== 0o700) chmodSync(path, 0o700)
    }
  }
  return true
}

function checkFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe WhatsApp authentication file.')
  return true
}

function readPrivate(path: string): Buffer {
  if (!checkFile(path)) throw new Error('Missing WhatsApp authentication file.')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe WhatsApp authentication file.')
    if (process.platform === 'win32') restrictToOwner(path)
    else if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function atomicWrite(dir: string, name: string, bytes: Buffer): void {
  const file = join(dir, name)
  checkFile(file)
  const tmp = join(dir, `.${name}.${randomUUID()}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try {
      if (process.platform === 'win32') restrictToOwner(tmp)
      else fchmodSync(fd, 0o600)
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
  } catch (err) {
    unlinkSync(tmp)
    throw err
  }
}

// The envelope version and channel are authenticated as well as the encrypted snapshot.
function encrypt(key: Buffer, context: Buffer, payload: string): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(context)
  const bytes = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), bytes])
}

function decrypt(key: Buffer, context: Buffer, encrypted: Buffer): string {
  if (encrypted.length <= 28) throw new Error('Incomplete WhatsApp authentication state.')
  const cipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12))
  cipher.setAAD(context)
  cipher.setAuthTag(encrypted.subarray(12, 28))
  return Buffer.concat([cipher.update(encrypted.subarray(28)), cipher.final()]).toString('utf8')
}

export async function clearWhatsAppAuth(dataDir: string, channelId: string): Promise<void> {
  const { root, dir, keyDir } = accountPaths(dataDir, channelId)
  writers.get(dir)?.()
  const paths = new Map<string, string[]>()
  for (const [area, path, name] of [['whatsapp-keys', keyDir, KEY_FILE], ['whatsapp-auth', dir, STATE_FILE]] as const) {
    if (!checkDirectory(root, channelId, area, false)) continue
    const files = readdirSync(path)
    for (const file of files) {
      if (file !== name && !TEMP_FILE.test(file)) throw new Error('Unexpected WhatsApp file.')
      checkFile(join(path, file))
    }
    paths.set(path, files)
  }
  for (const [path, files] of paths) {
    for (const file of files) unlinkSync(join(path, file))
    rmdirSync(path)
  }
}

export async function openWhatsAppAuth(
  dataDir: string, channelId: string, onError?: () => void,
): Promise<WhatsAppAuthSession> {
  const { root, dir, keyDir } = accountPaths(dataDir, channelId)
  if (writers.has(dir)) throw new Error('WhatsApp authentication state is already open.')
  let key: Buffer | undefined
  const keys = new Map<string, unknown>()
  const active = () => writers.get(dir) === close
  function close(): void {
    if (active()) writers.delete(dir)
    key?.fill(0)
    keys.clear()
  }
  writers.set(dir, close)
  try {
    const { BufferJSON, initAuthCreds, proto } = await import('@whiskeysockets/baileys')
    if (!active()) throw new Error('WhatsApp authentication cancelled.')
    checkDirectory(root, channelId, 'whatsapp-auth', true)
    checkDirectory(root, channelId, 'whatsapp-keys', true)
    const keyPath = join(keyDir, KEY_FILE)
    const statePath = join(dir, STATE_FILE)
    const context = Buffer.from(`opensuperbot:whatsapp:v1:${channelId}`)
    const exists = checkFile(statePath)
    if (exists !== checkFile(keyPath)) throw new Error('Incomplete WhatsApp authentication state.')
    key = exists ? readPrivate(keyPath) : randomBytes(32)
    let creds: AuthenticationCreds
    if (exists) {
      const saved = JSON.parse(decrypt(key, context, readPrivate(statePath)), BufferJSON.reviver) as {
        creds: AuthenticationCreds; keys: [string, unknown][]
      }
      creds = saved.creds
      for (const [id, value] of saved.keys) keys.set(id, value)
    } else {
      creds = initAuthCreds()
      atomicWrite(keyDir, KEY_FILE, key)
    }

    // Commit Signal batches and credentials together. No await between checking the session and rename.
    function persist(): void {
      if (!active() || !key) return
      try {
        if (!checkDirectory(root, channelId, 'whatsapp-auth', false)
          || !checkDirectory(root, channelId, 'whatsapp-keys', false) || !checkFile(keyPath)) {
          throw new Error('Missing storage.')
        }
        const payload = JSON.stringify({ creds, keys: [...keys] }, BufferJSON.replacer)
        atomicWrite(dir, STATE_FILE, encrypt(key, context, payload))
      } catch {
        close()
        onError?.()
        throw new Error('Could not save WhatsApp authentication state.')
      }
    }
    if (!exists) persist()

    const state: AuthenticationState = {
      creds,
      keys: {
        async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
          const result: Record<string, SignalDataTypeMap[T]> = Object.create(null)
          for (const id of ids) {
            const raw = keys.get(`${type}:${id}`)
            if (raw === undefined) continue
            const value = type === 'app-state-sync-key'
              ? proto.Message.AppStateSyncKeyData.fromObject(raw as Record<string, unknown>)
              : raw
            result[id] = value as SignalDataTypeMap[T]
          }
          return result
        },
        async set(data) {
          if (!active()) return
          for (const [type, entries] of Object.entries(data)) {
            for (const [id, value] of Object.entries(entries ?? {})) {
              const name = `${type}:${id}`
              if (value == null) keys.delete(name)
              else keys.set(name, value)
            }
          }
          persist()
        },
        // Baileys uses this to delete stored message secrets when a chat is cleared.
        async *listIds(type) {
          const prefix = `${type}:`
          for (const name of keys.keys()) if (name.startsWith(prefix)) yield name.slice(prefix.length)
        },
      },
    }
    return {
      state,
      async saveCreds(update) {
        if (!active()) return
        if (update) Object.assign(creds, update)
        persist()
      },
      async close() { close() },
      async clear() { if (active()) await clearWhatsAppAuth(dataDir, channelId) },
    }
  } catch {
    close()
    throw new Error('Could not open WhatsApp authentication state.')
  }
}
