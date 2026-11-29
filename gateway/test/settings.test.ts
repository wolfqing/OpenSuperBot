import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { openDb } from '../src/db.js'
import { createHardwareAutopilot } from '../src/hardware-probe.js'
import {
  SETTING_DEFAULTS, applySettings, currentConfig, needsSetup, readApiKey, readSavedSettings, resolveApiKey, resolveSettings, saveApiKey, saveSettings,
} from '../src/settings.js'
import { mountSettings } from '../src/settings-api.js'

describe('settings', () => {
  it('starts from defaults that match what the gateway uses without any env', () => {
    const c = loadConfig({})
    const { values, sources } = resolveSettings({}, {})
    expect(values).toEqual(SETTING_DEFAULTS)
    expect(values).toMatchObject({
      baseURL: c.baseURL, model: c.model, vision: c.vision, computers: c.computers, browserMirror: c.browserMirror,
    })
    expect(Object.values(sources).every((s) => s === 'default')).toBe(true)
  })

  it('stores what the operator saves and reads it back', () => {
    const db = openDb(':memory:')
    expect(readSavedSettings(db)).toEqual({})
    const saved = saveSettings(db, {
      provider: 'deepseek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', vision: false,
      language: 'zh-CN', theme: 'light', computers: 'local', browserMirror: 'https://cdn.npmmirror.com/binaries/playwright', checkUpdates: false,
    })
    expect(saved).toEqual({ ok: true })
    expect(readSavedSettings(db)).toEqual({
      provider: 'deepseek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', vision: false,
      language: 'zh-CN', theme: 'light', computers: 'local', browserMirror: 'https://cdn.npmmirror.com/binaries/playwright', checkUpdates: false,
    })
    const { values, sources } = resolveSettings({}, readSavedSettings(db))
    expect(values.model).toBe('deepseek-chat')
    expect(sources.model).toBe('saved')
    expect(sources.vision).toBe('saved')
  })

  it('lets null put a setting back to its default', () => {
    const db = openDb(':memory:')
    saveSettings(db, { model: 'deepseek-chat', language: 'en' })
    expect(saveSettings(db, { model: null })).toEqual({ ok: true })
    expect(readSavedSettings(db)).toEqual({ language: 'en' })
    expect(resolveSettings({}, readSavedSettings(db)).sources.model).toBe('default')
  })

  it('refuses unknown keys and bad values, and then saves nothing at all', () => {
    const db = openDb(':memory:')
    const result = saveSettings(db, {
      model: 'deepseek-chat', apiKey: 'sk-x', baseURL: 'file:///etc/passwd', vision: 'yes', language: 'fr', theme: 'neon',
      computers: 'cloud', browserMirror: 'ftp://mirror', provider: 'Deep Seek!', checkUpdates: 1,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(Object.fromEntries(result.errors.map((e) => [e.key, e.code]))).toEqual({
      apiKey: 'unknown_setting', baseURL: 'invalid', vision: 'invalid', language: 'invalid', theme: 'invalid', computers: 'invalid',
      browserMirror: 'invalid', provider: 'invalid', checkUpdates: 'invalid',
    })
    expect(readSavedSettings(db)).toEqual({})
    for (const model of ['', '   ', 'a\nb', 'x'.repeat(201)]) expect(saveSettings(db, { model }).ok).toBe(false)
    expect(saveSettings(db, { model: '  qwen-plus  ' })).toEqual({ ok: true })
    expect(readSavedSettings(db).model).toBe('qwen-plus')
    expect(saveSettings(db, { browserMirror: '' })).toEqual({ ok: true }) // 明确选官方源
    expect(saveSettings(db, { language: '', theme: 'system' })).toEqual({ ok: true }) // 跟随浏览器/系统
    expect(readSavedSettings(db)).toMatchObject({ language: '', theme: 'system' })
  })

  it('skips rows it cannot make sense of instead of failing to start', () => {
    const db = openDb(':memory:')
    const put = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)')
    put.run('model', '"grok-4-fast"')
    put.run('vision', 'not json')
    put.run('computers', '"cloud"')
    put.run('fromANewerBuild', '"whatever"')
    expect(readSavedSettings(db)).toEqual({ model: 'grok-4-fast' })
  })

  it('lets env vars win, and says so', () => {
    const env = {
      OPENSUPERBOT_API_BASE: 'http://localhost:11434/v1', OPENSUPERBOT_MODEL: 'qwen3', OPENSUPERBOT_VISION: '0',
      OPENSUPERBOT_COMPUTERS: 'docker', OPENSUPERBOT_BROWSER_MIRROR: ' ',
    }
    const { values, sources } = resolveSettings(env, { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', vision: true, computers: 'local' })
    expect(values).toMatchObject({ baseURL: 'http://localhost:11434/v1', model: 'qwen3', vision: false, computers: 'docker' })
    expect(sources).toMatchObject({ baseURL: 'env', model: 'env', vision: 'env', computers: 'env' })
    expect(sources.browserMirror).toBe('default') // 空白不算设了
    expect(sources.language).toBe('default') // 没有对应的环境变量
  })

  it('lays the resolved settings over the startup config', () => {
    const config = loadConfig({ OPENSUPERBOT_DATA: '/tmp/ogb-x' })
    const merged = applySettings(config, resolveSettings({}, { model: 'deepseek-chat', computers: 'local' }).values, 'sk-file')
    expect(merged).toMatchObject({ model: 'deepseek-chat', computers: 'local', apiKey: 'sk-file', dataDir: resolve('/tmp/ogb-x'), port: 4747 })
    expect(config.model).toBe('grok-4.7') // 原来的不动
  })
})

describe('the API key file', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ogb-key-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps the key in <data>/llm-key, readable only by you', () => {
    expect(readApiKey(dir)).toBe('')
    expect(saveApiKey(dir, '  sk-abc123  ')).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'llm-key'), 'utf8')).toBe('sk-abc123\n')
    if (process.platform !== 'win32') expect(statSync(join(dir, 'llm-key')).mode & 0o777).toBe(0o600)
    expect(readApiKey(dir)).toBe('sk-abc123')
  })

  it('limits the key to your account before it takes its place (the ACL, on Windows)', () => {
    const restrict = vi.fn((path: string) => { expect(existsSync(join(dir, 'llm-key'))).toBe(false); expect(existsSync(path)).toBe(true) })
    saveApiKey(dir, 'sk-acl', { restrict })
    expect(restrict).toHaveBeenCalledTimes(1)
    expect(restrict.mock.calls[0]![0]).toMatch(/llm-key\.\d+\.tmp$/)
    expect(readApiKey(dir)).toBe('sk-acl')
  })

  it('still saves the key when it cannot be limited, and says so', () => {
    const warn = vi.fn()
    saveApiKey(dir, 'sk-warn', { restrict: () => { throw new Error('whoami did not report a SID') }, warn })
    expect(readApiKey(dir)).toBe('sk-warn')
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not limit .*llm-key to your account: whoami did not report a SID/))
  })

  it('tightens a key file someone loosened, and creates the data dir if needed', () => {
    const nested = join(dir, 'fresh')
    saveApiKey(nested, 'sk-1')
    chmodSync(join(nested, 'llm-key'), 0o644)
    saveApiKey(nested, 'sk-2')
    if (process.platform !== 'win32') expect(statSync(join(nested, 'llm-key')).mode & 0o777).toBe(0o600)
    expect(readApiKey(nested)).toBe('sk-2')
  })

  it('removes the file when the key is cleared', () => {
    saveApiKey(dir, 'sk-abc')
    expect(saveApiKey(dir, '')).toEqual({ ok: true })
    expect(existsSync(join(dir, 'llm-key'))).toBe(false)
    expect(saveApiKey(dir, '')).toEqual({ ok: true }) // 本来就没有也不报错
  })

  it('refuses a key that would break the Authorization header', () => {
    for (const bad of ['sk a', 'sk\nInjected: 1', 'sk\u0000', 'x'.repeat(4097)]) {
      expect(saveApiKey(dir, bad)).toEqual({ ok: false, code: 'invalid' })
    }
    expect(existsSync(join(dir, 'llm-key'))).toBe(false)
  })

  it('prefers the env var over the file, and says where the key came from', () => {
    saveApiKey(dir, 'sk-file')
    expect(resolveApiKey({ OPENSUPERBOT_API_KEY: 'sk-env' }, dir)).toEqual({ key: 'sk-env', source: 'env' })
    expect(resolveApiKey({}, dir)).toEqual({ key: 'sk-file', source: 'file' })
    saveApiKey(dir, '')
    expect(resolveApiKey({}, dir)).toEqual({ key: '', source: 'none' })
  })
})

describe('currentConfig', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ogb-live-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('sees a saved setting and a new key file right away, and env vars still win', () => {
    const db = openDb(':memory:')
    const startup = loadConfig({ OPENSUPERBOT_DATA: dir })
    expect(currentConfig(startup, {}, db)).toMatchObject({ model: 'grok-4.7', apiKey: '', vision: false })
    saveSettings(db, { model: 'deepseek-chat', vision: true })
    saveApiKey(dir, 'sk-file')
    expect(currentConfig(startup, {}, db)).toMatchObject({ model: 'deepseek-chat', apiKey: 'sk-file', vision: true, dataDir: dir })
    expect(currentConfig(startup, { OPENSUPERBOT_MODEL: 'qwen3', OPENSUPERBOT_API_KEY: 'sk-env' }, db))
      .toMatchObject({ model: 'qwen3', apiKey: 'sk-env', vision: true })
  })
})

describe('the chosen provider', () => {
  it('brings its request fields along, and nothing when none is chosen', () => {
    const db = openDb(':memory:')
    const startup = loadConfig({ OPENSUPERBOT_DATA: '/tmp/ogb-none' })
    expect(currentConfig(startup, {}, db).extraBody).toEqual({})
    saveSettings(db, { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-6-luna' })
    expect(currentConfig(startup, {}, db)).toMatchObject({ api: 'responses', extraBody: { reasoning: { effort: 'low' } } })
    // 地址是环境变量给的：按老规矩走 OpenAI 兼容口，不套界面上选过的服务商
    expect(currentConfig(startup, { OPENSUPERBOT_API_BASE: 'https://llm.internal/v1' }, db)).toMatchObject({ api: 'chat', extraBody: {} })
  })
})

describe('needsSetup', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ogb-setup-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('is true on a fresh install, and false once there is a key, a keyless provider or the demo', () => {
    const db = openDb(':memory:')
    expect(needsSetup({}, db, dir)).toBe(true)
    saveSettings(db, { provider: 'deepseek' }) // 选了服务商、还没粘 key
    expect(needsSetup({}, db, dir)).toBe(true)
    saveApiKey(dir, 'sk-abc')
    expect(needsSetup({}, db, dir)).toBe(false)
    saveApiKey(dir, '')
    saveSettings(db, { provider: 'ollama' })
    expect(needsSetup({}, db, dir)).toBe(false)
    saveSettings(db, { provider: null, model: 'stub' })
    expect(needsSetup({}, db, dir)).toBe(false)
  })

  it('stays out of the way of anyone who configured the model with env vars', () => {
    const db = openDb(':memory:')
    for (const env of [{ OPENSUPERBOT_API_KEY: 'sk-x' }, { OPENSUPERBOT_MODEL: 'stub' }, { OPENSUPERBOT_API_BASE: 'http://localhost:11434/v1' }]) {
      expect(needsSetup(env, db, dir)).toBe(false)
    }
  })
})

describe('GET /api/hardware/autopilot', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ogb-hw-api-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('returns full autopilot report with live localLlm concurrency, locked state, and zero hostname leakage', async () => {
    const db = openDb(':memory:')
    saveSettings(db, { localLlmConcurrency: 2 })
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/version')) {
        return new Response(JSON.stringify({ version: '0.12.8' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        models: [{ name: 'qwen3:14b', size: 9_300_000_000, details: { parameter_size: '14B', quantization_level: 'Q4_K_M', family: 'qwen3' } }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof fetch

    const app = new Hono()
    const env = {}
    mountSettings(app, {
      db,
      env,
      startedWith: loadConfig({ OPENSUPERBOT_DATA: dir }),
      hardwareAutopilot: createHardwareAutopilot({
        platform: 'darwin',
        arch: 'arm64',
        totalmem: () => 32 * 1024 ** 3,
        cpus: () => Array.from({ length: 12 }, () => ({ model: 'Apple M3 Pro' })),
        env,
        fetchImpl,
      }),
    })

    const res = await app.request('/api/hardware/autopilot')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      hardware: {
        platform: 'darwin',
        arch: 'arm64',
        cpuModel: 'Apple M3 Pro',
        cpuCores: 12,
        totalRamGiB: 32,
        memoryKind: 'unified',
        effectiveVramGiB: 24,
      },
      ollama: {
        status: 'running',
        origin: 'http://localhost:11434',
        version: '0.12.8',
        versionWarning: null,
      },
      recommendation: {
        tier: 'high',
        preferCloud: false,
        recommendedConcurrency: 2,
        primaryModelId: 'qwen3:14b',
      },
      localLlm: {
        currentConcurrency: 2,
        locked: false,
      },
    })
    const host = hostname()
    if (host.length > 3) {
      expect(JSON.stringify(body)).not.toContain(host)
    }
  })

  it('reports localLlm.locked=true when OPENSUPERBOT_LOCAL_LLM_CONCURRENCY is set in env', async () => {
    const db = openDb(':memory:')
    const env = { OPENSUPERBOT_LOCAL_LLM_CONCURRENCY: '3' }
    const app = new Hono()
    mountSettings(app, {
      db,
      env,
      startedWith: loadConfig({ ...env, OPENSUPERBOT_DATA: dir }),
      hardwareAutopilot: createHardwareAutopilot({
        platform: 'darwin',
        arch: 'arm64',
        totalmem: () => 64 * 1024 ** 3,
        cpus: () => [{ model: 'Apple M2 Ultra' }],
        env,
        fetchImpl: vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      }),
    })

    const res = await app.request('/api/hardware/autopilot')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.localLlm).toEqual({ currentConcurrency: 3, locked: true })
    expect(body.recommendation.tier).toBe('workstation')
    expect(body.recommendation.recommendedConcurrency).toBe(4)
  })

  it('returns 400 invalid_base_url for malformed/userinfo URLs, remote_skipped for LAN/metadata, and honors refresh=1', async () => {
    const db = openDb(':memory:')
    let tagCalls = 0
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/tags')) {
        tagCalls += 1
        return new Response(JSON.stringify({ models: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ version: '0.12.7' }), { status: 200 })
    }) as unknown as typeof fetch

    const env = {}
    const app = new Hono()
    mountSettings(app, {
      db,
      env,
      startedWith: loadConfig({ OPENSUPERBOT_DATA: dir }),
      hardwareAutopilot: createHardwareAutopilot({
        platform: 'darwin',
        arch: 'arm64',
        totalmem: () => 16 * 1024 ** 3,
        cpus: () => [{ model: 'Apple M3' }],
        env,
        fetchImpl,
      }),
    })

    const invalidRes = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Fuser%3Apass%40localhost%3A11434')
    expect(invalidRes.status).toBe(400)
    expect(await invalidRes.json()).toEqual({ error: 'invalid_base_url' })

    const portZeroRes = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A0%2Fv1')
    expect(portZeroRes.status).toBe(400)
    expect(await portZeroRes.json()).toEqual({ error: 'invalid_base_url' })

    const lanRes = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2F192.168.1.50%3A11434%2Fv1')
    expect(lanRes.status).toBe(200)
    expect((await lanRes.json()).ollama).toEqual({
      status: 'remote_skipped',
      origin: null,
      version: null,
      versionWarning: null,
      installedModels: [],
    })

    const metaRes = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data')
    expect(metaRes.status).toBe(200)
    expect((await metaRes.json()).ollama.status).toBe('remote_skipped')
    expect(tagCalls).toBe(0)

    // Loopback hit + cache + refresh=1 bypass
    const ok1 = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1')
    expect(ok1.status).toBe(200)
    expect(tagCalls).toBe(1)

    const ok2 = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1')
    expect(ok2.status).toBe(200)
    expect(tagCalls).toBe(1)

    const ok3 = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1&refresh=1')
    expect(ok3.status).toBe(200)
    expect(tagCalls).toBe(2)

    const ok4 = await app.request('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1&refresh=true')
    expect(ok4.status).toBe(200)
    expect(tagCalls).toBe(3)
  })

  it('wires default hardwareAutopilot with env and fetchImpl when not explicitly injected', async () => {
    const db = openDb(':memory:')
    const seenUrls: string[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      seenUrls.push(url)
      if (url.endsWith('/api/version')) return new Response(JSON.stringify({ version: '0.12.7' }), { status: 200 })
      return new Response(JSON.stringify({ models: [] }), { status: 200 })
    }) as unknown as typeof fetch

    const app = new Hono()
    const env = { OLLAMA_HOST: ':11439' }
    mountSettings(app, {
      db,
      env,
      startedWith: loadConfig({ OPENSUPERBOT_DATA: dir }),
      fetchImpl,
    })

    const res = await app.request('/api/hardware/autopilot')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ollama.origin).toBe('http://127.0.0.1:11439')
    expect(body.ollama.status).toBe('running')
    expect(seenUrls.sort()).toEqual([
      'http://127.0.0.1:11439/api/tags',
      'http://127.0.0.1:11439/api/version',
    ])
    const host = hostname()
    if (host.length > 3) {
      expect(JSON.stringify(body)).not.toContain(host)
    }
  })
})
