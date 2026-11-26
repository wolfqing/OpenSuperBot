import { execFile as nodeExecFile } from 'node:child_process'
import type { Hono } from 'hono'
import type { Db } from '../db.js'
import type { Hub } from '../hub.js'
import { MACOS_SYSTEM_SETTINGS_URLS, type ExecFileFn } from './imessage.js'
import type { ChannelManager } from './manager.js'
import {
  createChannelAccount,
  deleteChannelAccount,
  getChannelAccount,
  listBotChannelGrants,
  listChannelAccounts,
  setBotChannelGrants,
  setChannelBotGrants,
  updateChannelAccount,
} from './store.js'
import type { BotChannelGrantInput, ChannelDriverKind, ChannelKind } from './types.js'

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const SUPPORTED_PHASE1_KINDS: ReadonlySet<string> = new Set(['imessage'])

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

function parseBotGrantArray(raw: unknown): { botId: string; canRead: boolean; canSend: boolean }[] | null {
  if (!Array.isArray(raw)) return null
  const out: { botId: string; canRead: boolean; canSend: boolean }[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.botId !== 'string' || !item.botId.trim()) return null
    out.push({
      botId: item.botId.trim(),
      canRead: item.canRead === true || item.canSend === true,
      canSend: item.canSend === true,
    })
  }
  return out
}

function parseChannelGrantArray(raw: unknown): BotChannelGrantInput[] | null {
  if (!Array.isArray(raw)) return null
  const out: BotChannelGrantInput[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.channelId !== 'string' || !item.channelId.trim()) return null
    out.push({
      channelId: item.channelId.trim(),
      canRead: item.canRead === true || item.canSend === true,
      canSend: item.canSend === true,
    })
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

  app.get('/api/channels', (c) => c.json(manager.snapshot()))

  app.post('/api/channels', async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown
    if (!isObject(body)) return c.json({ error: 'JSON object body required', code: 'invalid_body' }, 400)

    const kind = typeof body.kind === 'string' ? body.kind.trim() : ''
    if (!SUPPORTED_PHASE1_KINDS.has(kind)) {
      return c.json(
        { error: `Channel kind "${kind}" is not available yet.`, code: 'unsupported_channel_kind' },
        400,
      )
    }
    const driver: ChannelDriverKind =
      typeof body.driver === 'string' && body.driver.trim()
        ? (body.driver.trim() as ChannelDriverKind)
        : 'macos_local'
    if (kind === 'imessage' && driver !== 'macos_local') {
      return c.json({ error: 'iMessage only supports the macos_local driver.', code: 'invalid_driver' }, 400)
    }

    if (driver === 'macos_local') {
      const existingLocal = listChannelAccounts(db).find((a) => a.kind === 'imessage' && a.driver === 'macos_local')
      if (existingLocal) {
        return c.json(
          { error: 'A local macOS iMessage channel is already configured.', code: 'already_exists' },
          409,
        )
      }
    }

    const label = typeof body.label === 'string' ? body.label.trim() : undefined
    const allowlist = Array.isArray(body.allowlist)
      ? body.allowlist.filter((x): x is string => typeof x === 'string')
      : []
    const allowGroups = body.allowGroups === true
    const botGrants = body.botGrants !== undefined ? parseBotGrantArray(body.botGrants) : null
    if (body.botGrants !== undefined && !botGrants) {
      return c.json({ error: 'botGrants must be an array of { botId, canRead, canSend }.', code: 'invalid_grants' }, 400)
    }

    const created = createChannelAccount(db, {
      kind: kind as ChannelKind,
      driver,
      ...(label ? { label } : {}),
      config: { allowlist, allowGroups },
      now: now(),
    })

    if (botGrants) {
      setChannelBotGrants(db, created.id, botGrants, now())
    }

    const health = await manager.ensureAdapter(created.id)
    hub.broadcast({ type: 'channel_status_changed', channelId: created.id })
    return c.json({ id: created.id, health, state: manager.snapshot() }, 201)
  })

  app.patch('/api/channels/:id', async (c) => {
    const id = c.req.param('id')
    const existing = getChannelAccount(db, id)
    if (!existing) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)

    const body = (await c.req.json().catch(() => null)) as unknown
    if (!isObject(body)) return c.json({ error: 'JSON object body required', code: 'invalid_body' }, 400)

    const label = typeof body.label === 'string' ? body.label : undefined
    const allowlist = Array.isArray(body.allowlist)
      ? body.allowlist.filter((x): x is string => typeof x === 'string')
      : undefined
    const allowGroups = typeof body.allowGroups === 'boolean' ? body.allowGroups : undefined
    const pollIntervalMs =
      typeof body.pollIntervalMs === 'number' && Number.isFinite(body.pollIntervalMs)
        ? body.pollIntervalMs
        : undefined
    const botGrants = body.botGrants !== undefined ? parseBotGrantArray(body.botGrants) : null
    if (body.botGrants !== undefined && !botGrants) {
      return c.json({ error: 'botGrants must be an array of { botId, canRead, canSend }.', code: 'invalid_grants' }, 400)
    }

    updateChannelAccount(db, id, {
      ...(label !== undefined ? { label } : {}),
      ...(allowlist !== undefined || allowGroups !== undefined || pollIntervalMs !== undefined
        ? {
            config: {
              ...(allowlist !== undefined ? { allowlist } : {}),
              ...(allowGroups !== undefined ? { allowGroups } : {}),
              ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
            },
          }
        : {}),
      now: now(),
    })

    if (botGrants) {
      setChannelBotGrants(db, id, botGrants, now())
    }

    hub.broadcast({ type: 'channel_status_changed', channelId: id })
    return c.json(manager.snapshot())
  })

  app.delete('/api/channels/:id', async (c) => {
    const id = c.req.param('id')
    const existing = getChannelAccount(db, id)
    if (!existing) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)

    await manager.removeAdapter(id)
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

  app.get('/api/channels/:id/chats', async (c) => {
    const id = c.req.param('id')
    if (!getChannelAccount(db, id)) return c.json({ error: 'Channel not found', code: 'not_found' }, 404)
    const rawLimit = Number(c.req.query('limit') ?? 40)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 40
    try {
      const chats = await manager.discoverChatsForOperator(id, { limit })
      return c.json({ chats })
    } catch (err) {
      return c.json(
        {
          error: err instanceof Error ? err.message : String(err),
          code: 'chats_unavailable',
        },
        409,
      )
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
    const parsed = parseChannelGrantArray(body.grants)
    if (!parsed) {
      return c.json({ error: 'grants must be an array of { channelId, canRead, canSend }.', code: 'invalid_grants' }, 400)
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
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err), code: 'open_failed' },
        500,
      )
    }
  })
}
