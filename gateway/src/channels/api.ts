import { execFile as nodeExecFile } from 'node:child_process'
import type { Hono } from 'hono'
import type { Db } from '../db.js'
import type { Hub } from '../hub.js'
import { MACOS_SYSTEM_SETTINGS_URLS, type ExecFileFn } from './imessage.js'
import type { ChannelManager } from './manager.js'
import {
  createChannelAccount,
  deleteChannelAccount,
  getBotChannelGrant,
  getChannelAccount,
  listBotChannelGrants,
  listChannelAccounts,
  normalizeHandle,
  setBotChannelGrants,
  setChannelBotGrants,
  updateChannelAccount,
  whatsappPhone,
} from './store.js'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function validSettings(body: Record<string, unknown>, creating: boolean): boolean {
  const allowed = ['label', 'botGrants', 'allowGroups', 'allowlist', 'pollIntervalMs']
  if (creating) allowed.push('kind', 'driver')
  const { label, allowlist, allowGroups, pollIntervalMs } = body
  return Object.keys(body).every((key) => allowed.includes(key))
    && (label === undefined || (typeof label === 'string' && label.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(label)))
    && (allowGroups === undefined || typeof allowGroups === 'boolean')
    && (pollIntervalMs === undefined || (typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs)))
    && (allowlist === undefined || (Array.isArray(allowlist) && allowlist.length <= 500
      && allowlist.every((item) => typeof item === 'string' && normalizeHandle(item))))
}

function defaultExecOpen(
  file: string,
  args: readonly string[],
  opts: { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { timeout: opts.timeout ?? 5_000 }, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

type Access = { canRead: boolean; canSend: boolean }

function parseGrants<K extends 'channelId' | 'botId'>(
  db: Db, key: K, raw: unknown,
): (Record<K, string> & Access)[] | null {
  if (!Array.isArray(raw)) return null
  const lookup = db.prepare(key === 'channelId' ? 'SELECT id FROM channel_accounts WHERE id = ?' : 'SELECT id FROM bots WHERE id = ?')
  const seen = new Set<string>()
  const out: (Record<K, string> & Access)[] = []
  for (const item of raw) {
    if (!isObject(item)) return null
    const id = item[key]
    const { canRead, canSend } = item
    if (typeof id !== 'string' || seen.has(id) || !lookup.get(id)
      || typeof canRead !== 'boolean' || typeof canSend !== 'boolean' || (canSend && !canRead)) return null
    seen.add(id)
    out.push({ ...({ [key]: id } as Record<K, string>), canRead, canSend })
  }
  return out
}

export type ChannelsApiDeps = {
  db: Db
  manager: ChannelManager
  hub: Hub
  platform?: string
  execFileImpl?: ExecFileFn
  now?: () => number
}

export function mountChannels(app: Hono, deps: ChannelsApiDeps): void {
  const { db, manager, hub } = deps
  const platform = deps.platform ?? process.platform
  const execFileImpl = deps.execFileImpl ?? defaultExecOpen
  const now = deps.now ?? (() => Date.now())

  for (const path of ['/api/channels', '/api/channels/*', '/api/bots/:botId/channels']) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store')
      await next()
    })
  }

  app.get('/api/channels', (c) => c.json(manager.snapshot()))

  app.post('/api/channels', async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown
    if (!isObject(body)) return c.json({ error: 'JSON object body required', code: 'invalid_body' }, 400)

    const kind = body.kind
    const wa = kind === 'whatsapp'
    if (!(wa && manager.snapshot().whatsappAvailable) && !(kind === 'imessage' && platform === 'darwin')) {
      return c.json({ error: 'Channel unavailable on this gateway.', code: 'unsupported_channel_kind' }, 400)
    }
    const driver = wa ? 'baileys' : 'macos_local'
    if (body.driver !== undefined && body.driver !== driver) {
      return c.json({ error: 'Unsupported driver for this channel.', code: 'invalid_driver' }, 400)
    }
    if (!validSettings(body, true)) return c.json({ error: 'Invalid channel settings.', code: 'invalid_body' }, 400)
    if (wa && Object.keys(body).some((key) => !['kind', 'driver', 'label'].includes(key))) {
      return c.json({ error: 'Link WhatsApp before configuring access.', code: 'pair_first' }, 400)
    }
    if (listChannelAccounts(db).some((a) => a.kind === kind && a.driver === driver)) {
      return c.json({ error: 'This local channel is already configured.', code: 'already_exists' }, 409)
    }

    const label = typeof body.label === 'string' ? body.label.trim() : undefined
    const allowlist = Array.isArray(body.allowlist)
      ? body.allowlist.filter((x): x is string => typeof x === 'string')
      : []
    const allowGroups = body.allowGroups === true
    const botGrants = body.botGrants !== undefined ? parseGrants(db, 'botId', body.botGrants) : null
    if (body.botGrants !== undefined && !botGrants) {
      return c.json({ error: 'botGrants must be an array of { botId, canRead, canSend }.', code: 'invalid_grants' }, 400)
    }

    const created = db.transaction(() => {
      const channel = createChannelAccount(db, {
        kind,
        driver,
        label: label || (wa ? 'WhatsApp' : undefined),
        config: { allowlist, allowGroups, ...(typeof body.pollIntervalMs === 'number' ? { pollIntervalMs: body.pollIntervalMs } : {}) },
        now: now(),
      })
      if (botGrants) setChannelBotGrants(db, channel.id, botGrants, now())
      return channel
    })()

    const health = wa ? await manager.testChannel(created.id) : await manager.ensureAdapter(created.id)
    hub.broadcast({ type: 'channel_status_changed', channelId: created.id })
    return c.json({ id: created.id, health, state: manager.snapshot() }, 201)
  })

  app.patch('/api/channels/:id', async (c) => {
    const id = c.req.param('id')
    const body = (await c.req.json().catch(() => null)) as unknown
    const existing = getChannelAccount(db, id)
    if (!existing) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)

    if (!isObject(body)) return c.json({ error: 'JSON object body required', code: 'invalid_body' }, 400)

    if (!validSettings(body, false)) return c.json({ error: 'Invalid channel settings.', code: 'invalid_body' }, 400)
    const label = typeof body.label === 'string' ? body.label : undefined
    const allowlist = Array.isArray(body.allowlist)
      ? body.allowlist.filter((x): x is string => typeof x === 'string')
      : undefined
    const allowGroups = typeof body.allowGroups === 'boolean' ? body.allowGroups : undefined
    if (existing.kind === 'whatsapp') {
      if (allowGroups || body.pollIntervalMs !== undefined || allowlist?.some((h) => !whatsappPhone(h))) {
        return c.json({ error: 'Use international phone numbers for WhatsApp direct chats.', code: 'invalid_contact' }, 400)
      }
      if (!manager.getHealth(id)?.ok && allowlist?.some((h) => !existing.config.allowlist.includes(whatsappPhone(h)!))) {
        return c.json({ error: 'Link WhatsApp before granting access.', code: 'pair_first' }, 409)
      }
    }
    const pollIntervalMs =
      typeof body.pollIntervalMs === 'number' && Number.isFinite(body.pollIntervalMs)
        ? body.pollIntervalMs
        : undefined
    const botGrants = body.botGrants !== undefined ? parseGrants(db, 'botId', body.botGrants) : null
    if (body.botGrants !== undefined && !botGrants) {
      return c.json({ error: 'botGrants must be an array of { botId, canRead, canSend }.', code: 'invalid_grants' }, 400)
    }

    if (existing.kind === 'whatsapp' && !manager.getHealth(id)?.ok && botGrants?.some((grant) => {
      const previous = getBotChannelGrant(db, grant.botId, id)
      return (grant.canRead && !previous?.canRead) || (grant.canSend && !previous?.canSend)
    })) {
      return c.json({ error: 'Link WhatsApp before granting access.', code: 'pair_first' }, 409)
    }

    db.transaction(() => {
      updateChannelAccount(db, id, {
        ...(label !== undefined ? { label } : {}),
        config: {
          ...(allowlist !== undefined
            ? { allowlist: existing.kind === 'whatsapp' ? allowlist.map((h) => whatsappPhone(h)!) : allowlist }
            : {}),
          ...(allowGroups !== undefined ? { allowGroups } : {}),
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
        },
        now: now(),
      })
      if (botGrants) setChannelBotGrants(db, id, botGrants, now())
    })()

    if (pollIntervalMs !== undefined && pollIntervalMs !== existing.config.pollIntervalMs) {
      await manager.ensureAdapter(id)
    }
    hub.broadcast({ type: 'channel_status_changed', channelId: id })
    return c.json(manager.snapshot())
  })

  app.delete('/api/channels/:id', async (c) => {
    const id = c.req.param('id')
    const existing = getChannelAccount(db, id)
    if (!existing) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)

    if (existing.kind === 'whatsapp') {
      try {
        await manager.logout(id)
      } catch {
        return c.json({ error: 'Could not clear linked device credentials. Please retry.', code: 'logout_failed' }, 500)
      }
    } else {
      await manager.removeAdapter(id)
    }
    deleteChannelAccount(db, id)
    hub.broadcast({ type: 'channel_status_changed', channelId: id })
    return c.json(manager.snapshot())
  })

  app.post('/api/channels/:id/test', async (c) => {
    const id = c.req.param('id')
    const health = await manager.testChannel(id)
    if (!health) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)
    return c.json({ ok: health.ok, health, state: manager.snapshot() })
  })

  app.get('/api/channels/:id/qr', async (c) => {
    const id = c.req.param('id')
    if (getChannelAccount(db, id)?.kind !== 'whatsapp') {
      return c.json({ error: 'Channel not found', code: 'not_found' }, 404)
    }
    const value = manager.pairingQr(id)
    if (!value) return c.json({ qr: null })
    try {
      const { default: QRCode } = await import('qrcode')
      const image = await QRCode.toDataURL(value, { width: 384, margin: 4 })
      return c.json({ qr: manager.pairingQr(id) === value ? image : null })
    } catch {
      return c.json({ error: 'Could not render the pairing code.', code: 'qr_failed' }, 500)
    }
  })

  app.get('/api/channels/:id/chats', async (c) => {
    const id = c.req.param('id')
    if (!getChannelAccount(db, id)) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)
    const rawLimit = Number(c.req.query('limit') ?? 40)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 40
    try {
      const chats = await manager.discoverChatsForOperator(id, { limit })
      return c.json({ chats })
    } catch {
      return c.json({ error: 'Recent chats are unavailable.', code: 'chats_unavailable' }, 409)
    }
  })

  app.get('/api/bots/:botId/channels', (c) => {
    const botId = c.req.param('botId')
    const bot = db.prepare('SELECT id FROM bots WHERE id = ?').get(botId) as { id: string } | undefined
    if (!bot) return c.json({ error: 'Unknown teammate', code: 'unknown_bot' }, 404)
    const grants = listBotChannelGrants(db, botId).map((g) => ({
      channelId: g.channelId,
      canRead: g.canRead,
      canSend: g.canSend,
    }))
    return c.json({ botId, grants })
  })

  app.put('/api/bots/:botId/channels', async (c) => {
    const botId = c.req.param('botId')
    const bot = db.prepare('SELECT id FROM bots WHERE id = ?').get(botId) as { id: string } | undefined
    if (!bot) return c.json({ error: 'Unknown teammate', code: 'unknown_bot' }, 404)

    const body = (await c.req.json().catch(() => null)) as unknown
    if (!isObject(body)) return c.json({ error: 'JSON object body required', code: 'invalid_body' }, 400)
    const parsed = parseGrants(db, 'channelId', body.grants)
    if (!parsed) {
      return c.json({ error: 'grants must be an array of { channelId, canRead, canSend }.', code: 'invalid_grants' }, 400)
    }

    for (const grant of parsed) {
      const channel = getChannelAccount(db, grant.channelId)
      if (channel?.kind !== 'whatsapp' || manager.getHealth(channel.id)?.ok) continue
      const previous = getBotChannelGrant(db, botId, channel.id)
      if ((grant.canRead && !previous?.canRead) || (grant.canSend && !previous?.canSend)) {
        return c.json({ error: 'Link WhatsApp before granting access.', code: 'pair_first' }, 409)
      }
    }
    const saved = setBotChannelGrants(db, botId, parsed, now()).map((g) => ({
      channelId: g.channelId,
      canRead: g.canRead,
      canSend: g.canSend,
    }))
    hub.broadcast({ type: 'channel_status_changed' })
    return c.json({ botId, grants: saved, state: manager.snapshot() })
  })

  app.post('/api/channels/macos/open-settings', async (c) => {
    if (platform !== 'darwin') {
      return c.json({ error: 'System Settings deep links are only supported on macOS.', code: 'unsupported_platform' }, 400)
    }
    const body = (await c.req.json().catch(() => null)) as unknown
    const target = isObject(body) && typeof body.target === 'string' ? body.target.trim() : ''
    if (target !== 'full_disk_access' && target !== 'automation') {
      return c.json({ error: 'target must be "full_disk_access" or "automation".', code: 'invalid_target' }, 400)
    }
    const url = MACOS_SYSTEM_SETTINGS_URLS[target]
    try {
      await execFileImpl('open', [url], { timeout: 5_000 })
      return c.json({ ok: true, target })
    } catch {
      return c.json({ error: 'Could not open System Settings.', code: 'open_failed' }, 500)
    }
  })
}
