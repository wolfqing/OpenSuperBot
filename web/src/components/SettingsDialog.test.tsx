import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n'
import type { AboutInfo, ConnectionsState, HardwareAutopilotReport, LlmQueueSnapshot, ModelConnection, ProviderPreset, QuietDigestSummary, SettingsView, SetupInfo } from '../types'
import { SettingsDialog } from './SettingsDialog'

const providers: ProviderPreset[] = [
  { id: 'deepseek', name: 'DeepSeek', region: 'cn', api: 'chat', baseURL: 'https://api.deepseek.com', needsKey: true, keyUrl: '', defaultModel: 'deepseek-flash', vision: true, docsUrl: '' },
]
const main: ModelConnection = {
  id: 'main', name: '', provider: 'deepseek', api: 'chat', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', vision: true,
  builtIn: true, key: { set: true, masked: 'sk-…1234', source: 'file' }, locked: [],
}
const other: ModelConnection = { ...main, id: 'c-12345678', name: 'Claude', provider: 'anthropic', builtIn: false }
const llms: ConnectionsState = { connections: [main, other], bots: {} }

const view = (over: Partial<SettingsView['values']> = {}, sources: Record<string, 'env' | 'saved' | 'default'> = {}, needsRestart: string[] = []): SettingsView => ({
  values: {
    provider: 'deepseek', baseURL: 'https://api.deepseek.com', model: 'deepseek-flash', vision: true, language: '',
    computers: 'auto', browserMirror: '', checkUpdates: true, ...over,
  },
  sources: { computers: 'default', browserMirror: 'default', ...sources },
  apiKey: { set: true, masked: 'sk-…1234', source: 'file' },
  needsRestart,
})
const setup: SetupInfo = {
  needsSetup: false, chiefId: 'chief', demo: false,
  computers: {
    kind: 'local', choice: 'auto', why: 'docker_image_missing', docker: { reachable: true, imageReady: false },
    browser: { state: 'missing' }, download: { approxMB: 190, onDiskMB: 370 },
    browserMirror: { current: '', suggested: { url: 'https://cdn.npmmirror.com/binaries/playwright', owner: 'npmmirror.com' } },
    sandbox: { available: true },
  },
}
const about: AboutInfo = {
  version: null, dataDir: '/home/me/.opensuperbot', port: 4748, logs: 'stdout', runtime: { node: '24.14.0', platform: 'darwin', arch: 'arm64' }, computers: 'local',
}

function mockFetch(routes: Record<string, (body: Record<string, unknown>) => { status?: number; body: unknown }>) {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    const method = init?.method ?? 'GET'
    calls.push({ method, path, body })
    const route = routes[`${method} ${path}`]
    const reply = route ? route(body) : { status: 404, body: {} }
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  }))
  return calls
}

function gateway(settings: SettingsView, extra: Record<string, (body: Record<string, unknown>) => { status?: number; body: unknown }> = {}) {
  return mockFetch({
    'GET /api/settings': () => ({ body: settings }),
    'GET /api/setup': () => ({ body: setup }),
    'GET /api/about': () => ({ body: about }),
    'GET /api/profile': () => ({ body: { content: '', updatedAt: null, maxChars: 4000 } }),
    ...extra,
  })
}

function show(opts: { lang?: 'en' | 'zh-CN'; theme?: 'dark' | 'light' | 'system'; quietDigestTick?: number; profileTick?: number; profileUpdatedAt?: number | null } = {}) {
  const props = { onLanguage: vi.fn(), onTheme: vi.fn(), onBrowser: vi.fn(), onModels: vi.fn(), onWizard: vi.fn(), onSignedOut: vi.fn(), onClose: vi.fn() }
  const renderView = (tick?: number, pTick?: number, pUpdatedAt?: number | null) => (
    <I18nProvider lang={opts.lang ?? 'en'}>
      <SettingsDialog
        llms={llms}
        providers={providers}
        browser={null}
        language=""
        theme={opts.theme ?? 'dark'}
        {...(tick !== undefined ? { quietDigestTick: tick } : {})}
        {...(pTick !== undefined ? { profileTick: pTick } : {})}
        {...(pUpdatedAt !== undefined ? { profileUpdatedAt: pUpdatedAt } : {})}
        {...props}
      />
    </I18nProvider>
  )
  const rendered = render(renderView(opts.quietDigestTick, opts.profileTick, opts.profileUpdatedAt))
  return {
    ...props,
    unmount: rendered.unmount,
    rerenderTick: (tick: number) => rendered.rerender(renderView(tick, opts.profileTick, opts.profileUpdatedAt)),
    rerenderProfileTick: (pTick: number, pUpdatedAt?: number | null) => rendered.rerender(renderView(opts.quietDigestTick, pTick, pUpdatedAt)),
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('SettingsDialog', () => {
  it('sums up the model, the computer and where things live', async () => {
    gateway(view())
    const user = userEvent.setup()
    const p = show()
    expect(await screen.findByText(/Default: DeepSeek · deepseek-flash/)).toBeInTheDocument()
    expect(screen.getByText(/1 more connection/)).toBeInTheDocument()
    expect(screen.getByText('Teammates are using: This computer.')).toBeInTheDocument()
    expect(screen.getByText(/image is not built yet, so teammates use this computer for now/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Automatic/)).toBeChecked()
    expect(screen.getByText('Run from source (no version number)')).toBeInTheDocument()
    expect(screen.getByText('/home/me/.opensuperbot')).toBeInTheDocument()
    expect(screen.getByText('4748')).toBeInTheDocument()
    expect(screen.getByText('Printed in the terminal that runs the gateway')).toBeInTheDocument()
    expect(screen.getByText('Node 24.14.0 · darwin/arm64')).toBeInTheDocument()
    const author = screen.getByRole('link', { name: 'wolfqing' })
    expect(author).toHaveAttribute('href', 'https://github.com/wolfqing')
    expect(author).toHaveAttribute('target', '_blank')
    const contributors = screen.getByRole('link', { name: 'open-source contributors' })
    expect(contributors).toHaveAttribute('href', 'https://github.com/wolfqing/OpenSuperBot/graphs/contributors')
    const repo = screen.getByRole('link', { name: 'GitHub' })
    expect(repo).toHaveAttribute('href', 'https://github.com/wolfqing/OpenSuperBot')
    await user.click(screen.getByRole('button', { name: 'Manage AI models…' }))
    expect(p.onModels).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Run the setup again' }))
    expect(p.onWizard).toHaveBeenCalled()
  })

  it('switching computers saves it and says a restart is needed when the gateway says so', async () => {
    const calls = gateway(view(), { 'PUT /api/settings': (b) => ({ body: view({ computers: b.computers as 'docker' }, { computers: 'saved' }, ['computers']) }) })
    const user = userEvent.setup()
    show()
    await user.click(await screen.findByLabelText(/^Docker/))
    expect(await screen.findByText('Restart the gateway for this to take effect.')).toBeInTheDocument()
    expect(calls.at(-1)).toEqual({ method: 'PUT', path: '/api/settings', body: { computers: 'docker' } })
  })

  it('a choice pinned by an environment variable is read-only and says where to change it', async () => {
    gateway(view({ computers: 'local', browserMirror: 'https://mirror.example' }, { computers: 'env', browserMirror: 'env' }))
    show()
    expect(await screen.findByText(/OPENSUPERBOT_COMPUTERS; change it there/)).toBeInTheDocument()
    expect(screen.getByLabelText(/^Docker/)).toBeDisabled()
    expect(screen.getByLabelText('Where the browser downloads from')).toBeDisabled()
    expect(screen.getByText(/OPENSUPERBOT_BROWSER_MIRROR; change it there/)).toBeInTheDocument()
  })

  it('in demo mode, offers to connect a real model through the wizard', async () => {
    gateway(view({ model: 'stub', provider: '' }))
    const user = userEvent.setup()
    const p = show()
    expect(await screen.findByText(/Demo mode: replies are scripted/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Connect a real model' }))
    expect(p.onWizard).toHaveBeenCalled()
  })

  it('sets the browser mirror, with the suggestion one click away, and shows a refusal', async () => {
    let reject = false
    const calls = gateway(view(), {
      'PUT /api/settings': (b) => (reject
        ? { status: 400, body: { error: 'invalid_settings', errors: [{ key: 'browserMirror', code: 'invalid' }] } }
        : { body: view({ browserMirror: b.browserMirror as string }) }),
    })
    const user = userEvent.setup()
    show()
    await user.click(await screen.findByRole('button', { name: 'Use npmmirror.com' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(calls.at(-1)!.body).toEqual({ browserMirror: 'https://cdn.npmmirror.com/binaries/playwright' }))
    reject = true
    const input = screen.getByLabelText('Where the browser downloads from')
    await user.clear(input)
    await user.type(input, 'not a url')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This value is not valid.')).toBeInTheDocument()
  })

  it('downloads the browser when there is none', async () => {
    gateway(view(), { 'POST /api/setup/browser': () => ({ status: 202, body: { browser: { state: 'downloading', item: null, percent: null, totalMiB: null } } }) })
    const user = userEvent.setup()
    const p = show()
    expect(await screen.findByText(/about 190 MB/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Download' }))
    await waitFor(() => expect(p.onBrowser).toHaveBeenCalledWith({ state: 'downloading', item: null, percent: null, totalMiB: null }))
  })

  it('speaks Chinese', async () => {
    gateway(view())
    show({ lang: 'zh-CN' })
    expect(await screen.findByText('同事现在用的是：这台电脑。')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument()
    expect(screen.getByText('源码版（没有版本号）')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'wolfqing' })).toHaveAttribute('href', 'https://github.com/wolfqing')
    expect(screen.getByRole('link', { name: '开源贡献者' })).toHaveAttribute(
      'href',
      'https://github.com/wolfqing/OpenSuperBot/graphs/contributors',
    )
    expect(screen.getByRole('link', { name: 'GitHub 仓库' })).toHaveAttribute(
      'href',
      'https://github.com/wolfqing/OpenSuperBot',
    )
  })

  it('shows the desktop app version when opened in the app, and nothing extra in a browser', async () => {
    gateway(view())
    const info = vi.fn(async () => ({ version: '0.6.0', platform: 'darwin', electron: '44.9.3' }))
    vi.stubGlobal('opensuperbot', { info, loginItem: { get: vi.fn(async () => ({ supported: true, enabled: false })), set: vi.fn() } })
    show()
    expect(await screen.findByText('Desktop app 0.6.0 (Electron 44.9.3)')).toBeInTheDocument()
  })

  it('in a browser there is no app row', async () => {
    gateway(view())
    show()
    await screen.findByText('Run from source (no version number)')
    expect(screen.queryByText(/Desktop app/)).toBeNull()
    expect(screen.queryByLabelText(/when I log in/)).toBeNull()
  })

  it('in the app, start at login: shows the real state, changes it, and says when macOS has it turned off', async () => {
    gateway(view())
    let next: { supported: boolean; enabled: boolean; why?: string } = { supported: true, enabled: false, why: 'needs_approval' }
    const set = vi.fn(async () => next)
    vi.stubGlobal('opensuperbot', {
      info: vi.fn(async () => ({ version: '0.6.0', platform: 'darwin', electron: '44.9.3' })),
      loginItem: { get: vi.fn(async () => ({ supported: true, enabled: true })), set },
    })
    const user = userEvent.setup()
    show()
    expect(await screen.findByRole('heading', { name: 'Desktop app' })).toBeInTheDocument()
    const box = await screen.findByLabelText('Open OpenSuperBot when I log in to this computer')
    expect(box).toBeChecked()
    expect(screen.getByText(/Closing the window keeps it running/)).toBeInTheDocument()
    next = { supported: true, enabled: false }
    await user.click(box)
    expect(set).toHaveBeenCalledWith(false)
    await waitFor(() => expect(box).not.toBeChecked())
    next = { supported: true, enabled: false, why: 'needs_approval' }
    await user.click(box)
    expect(await screen.findByText(/System Settings → General → Login Items/)).toBeInTheDocument()
    expect(box).not.toBeChecked()
    set.mockRejectedValueOnce(new Error('EACCES'))
    await user.click(box)
    expect(await screen.findByText(/Couldn’t change this/)).toBeInTheDocument()
  })

  it('in the app run from source, says start at login needs the installed app', async () => {
    gateway(view())
    vi.stubGlobal('opensuperbot', {
      info: vi.fn(async () => ({ version: '0.6.0-dev', platform: 'darwin', electron: '44.9.3', update: null })),
      loginItem: { get: vi.fn(async () => ({ supported: false, enabled: false, why: 'unpackaged' })), set: vi.fn() },
    })
    show({ lang: 'zh-CN' })
    expect(await screen.findByText('开机自启只在安装版里有，源码跑的不行。')).toBeInTheDocument()
    expect(screen.queryByLabelText('登录电脑时自动打开 OpenSuperBot')).toBeNull()
    expect(screen.getByLabelText('启动时检查有没有新版本')).toBeChecked()
  })

  it('in the app, toggles startup update checks and shows a download link when a newer version exists', async () => {
    const calls = gateway(view(), {
      'PUT /api/settings': (b) => ({ body: view({ checkUpdates: Boolean(b.checkUpdates) }, { checkUpdates: 'saved' }) }),
    })
    vi.stubGlobal('opensuperbot', {
      info: vi.fn(async () => ({
        version: '0.6.0',
        platform: 'darwin',
        electron: '44.9.3',
        update: { version: '0.7.0', url: 'https://github.com/wolfqing/OpenSuperBot/releases/tag/v0.7.0' },
      })),
      loginItem: { get: vi.fn(async () => ({ supported: true, enabled: false })), set: vi.fn() },
    })
    const user = userEvent.setup()
    show()
    expect(await screen.findByText('Version 0.7.0 is available.')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Download from GitHub' })
    expect(link).toHaveAttribute('href', 'https://github.com/wolfqing/OpenSuperBot/releases/tag/v0.7.0')
    expect(link).toHaveAttribute('target', '_blank')

    const check = screen.getByLabelText('Check for a newer version on startup')
    expect(check).toBeChecked()
    await user.click(check)
    await waitFor(() => expect(calls.at(-1)).toEqual({ method: 'PUT', path: '/api/settings', body: { checkUpdates: false } }))
    expect(check).not.toBeChecked()
  })

  it('switches appearance between dark, light and follow system', async () => {
    const calls = gateway(view(), {
      'PUT /api/settings': (b) => ({ body: view({ theme: b.theme as 'light' | 'dark' | 'system' }, { theme: 'saved' }) }),
    })
    const user = userEvent.setup()
    const p = show()
    expect(await screen.findByLabelText('Dark')).toBeChecked()
    await user.click(screen.getByLabelText('Light'))
    expect(p.onTheme).toHaveBeenCalledWith('light')
    await waitFor(() => expect(calls.at(-1)).toEqual({ method: 'PUT', path: '/api/settings', body: { theme: 'light' } }))
    await user.click(screen.getByLabelText('Follow system'))
    expect(p.onTheme).toHaveBeenCalledWith('system')
  })

  it('toggles Quiet Hours, saves start/end times, shows pending digest count, and delivers now', async () => {
    let quietState: SettingsView['values'] = {
      ...view().values,
      quietHoursEnabled: false,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
    }
    let digestSummary: QuietDigestSummary = {
      enabled: false,
      active: false,
      start: '22:00',
      end: '08:00',
      timeZone: 'America/Los_Angeles',
      pendingCount: 2,
      byBot: [{ botId: 'researcher', count: 2, latestAt: Date.now() }],
    }

    const calls = gateway(view(quietState), {
      'GET /api/quiet-digest': () => ({ body: digestSummary }),
      'PUT /api/settings': (b) => {
        if ('quietHoursEnabled' in b) {
          quietState = { ...quietState, quietHoursEnabled: Boolean(b.quietHoursEnabled) }
          digestSummary = { ...digestSummary, enabled: quietState.quietHoursEnabled!, active: quietState.quietHoursEnabled! }
        }
        if ('quietHoursStart' in b) {
          quietState = { ...quietState, quietHoursStart: String(b.quietHoursStart) }
          digestSummary = { ...digestSummary, start: quietState.quietHoursStart! }
        }
        if ('quietHoursEnd' in b) {
          quietState = { ...quietState, quietHoursEnd: String(b.quietHoursEnd) }
          digestSummary = { ...digestSummary, end: quietState.quietHoursEnd! }
        }
        return { body: view(quietState, { quietHoursEnabled: 'saved', quietHoursStart: 'saved', quietHoursEnd: 'saved' }) }
      },
      'POST /api/quiet-digest/flush': () => {
        const flushed = digestSummary.pendingCount
        digestSummary = { ...digestSummary, pendingCount: 0, byBot: [] }
        return { body: { flushed, threads: ['dm:researcher'] } }
      },
    })

    const user = userEvent.setup()
    show()

    const toggle = await screen.findByLabelText('Hold non-urgent scheduled checks for a morning digest')
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('Timezone: America/Los_Angeles')).toBeInTheDocument()
    expect(screen.getByText('2 updates waiting for the morning digest')).toBeInTheDocument()

    await user.click(toggle)
    await waitFor(() => {
      expect(calls).toContainEqual({ method: 'PUT', path: '/api/settings', body: { quietHoursEnabled: true } })
    })
    expect(await screen.findByText('Quiet Hours active now')).toBeInTheDocument()

    const startInput = screen.getByLabelText('Starts') as HTMLInputElement
    const endInput = screen.getByLabelText('Ends') as HTMLInputElement
    const saveQuietBtn = screen.getByRole('button', { name: 'Save (Quiet Hours)' })
    expect(saveQuietBtn).toBeDisabled()

    fireEvent.change(startInput, { target: { value: '23:30' } })
    fireEvent.change(endInput, { target: { value: '23:30' } })
    expect(screen.getByText(/Start and end are the same/)).toBeInTheDocument()

    fireEvent.change(endInput, { target: { value: '07:15' } })
    expect(saveQuietBtn).not.toBeDisabled()
    await user.click(saveQuietBtn)
    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/settings',
        body: { quietHoursStart: '23:30', quietHoursEnd: '07:15' },
      })
    })
    await waitFor(() => expect(saveQuietBtn).toBeDisabled())

    const deliverBtn = screen.getByRole('button', { name: 'Deliver now' })
    await user.click(deliverBtn)
    await waitFor(() => {
      expect(calls).toContainEqual({ method: 'POST', path: '/api/quiet-digest/flush', body: {} })
    })
    expect(await screen.findByText('Delivered 2 buffered updates.')).toBeInTheDocument()
    expect(await screen.findByText('No updates waiting')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Deliver now' })).toBeNull()
  })

  it('uses singular copy when flushing 1 buffered update and clears feedback on quiet time edits or new pending updates', async () => {
    let digestSummary: QuietDigestSummary = {
      enabled: true,
      active: true,
      start: '22:00',
      end: '08:00',
      timeZone: 'UTC',
      pendingCount: 1,
      byBot: [{ botId: 'chief', count: 1, latestAt: Date.now() }],
    }
    gateway(view({ quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00' }), {
      'GET /api/quiet-digest': () => ({ body: digestSummary }),
      'PUT /api/settings': () => ({ status: 400, body: { error: 'invalid_settings', errors: [{ key: 'quietHoursStart', code: 'invalid' }] } }),
      'POST /api/quiet-digest/flush': () => {
        digestSummary = { ...digestSummary, pendingCount: 0, byBot: [] }
        return { body: { flushed: 1, threads: ['dm:chief'] } }
      },
    })

    const user = userEvent.setup()
    const { rerenderTick } = show({ quietDigestTick: 0 })

    expect(await screen.findByText('1 update waiting for the morning digest')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Deliver now' }))
    expect(await screen.findByText('Delivered 1 buffered update.')).toBeInTheDocument()
    expect(await screen.findByText('No updates waiting')).toBeInTheDocument()

    // Incoming WS refresh with new pending updates clears stale delivery confirmation
    digestSummary = { ...digestSummary, pendingCount: 1, byBot: [{ botId: 'chief', count: 1, latestAt: Date.now() }] }
    rerenderTick(1)
    expect(await screen.findByText('1 update waiting for the morning digest')).toBeInTheDocument()
    expect(screen.queryByText('Delivered 1 buffered update.')).toBeNull()

    // Editing quietStart clears stale quietHoursStart field errors
    const startInput = screen.getByLabelText('Starts') as HTMLInputElement
    fireEvent.change(startInput, { target: { value: '23:00' } })
    await user.click(screen.getByRole('button', { name: 'Save (Quiet Hours)' }))
    expect(await screen.findByText('This value is not valid.')).toBeInTheDocument()
    fireEvent.change(startInput, { target: { value: '21:30' } })
    expect(screen.queryByText('This value is not valid.')).toBeNull()
  })

  it('ignores stale out-of-order fetchQuietDigest responses and preserves panel on transient refresh failures', async () => {
    let digestCall = 0
    let releaseStale!: (res: Response) => void
    const initialSummary: QuietDigestSummary = {
      enabled: true,
      active: true,
      start: '22:00',
      end: '08:00',
      timeZone: 'America/Los_Angeles',
      pendingCount: 2,
      byBot: [{ botId: 'chief', count: 2, latestAt: Date.now() }],
    }
    const emptySummary: QuietDigestSummary = { ...initialSummary, pendingCount: 0, byBot: [] }

    vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (method === 'GET' && path === '/api/settings') {
        return json(view({ quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00' }))
      }
      if (method === 'GET' && path === '/api/setup') return json(setup)
      if (method === 'GET' && path === '/api/about') return json(about)
      if (method === 'POST' && path === '/api/quiet-digest/flush') {
        return json({ flushed: 2, threads: ['dm:chief'] })
      }
      if (method === 'GET' && path === '/api/quiet-digest') {
        digestCall += 1
        if (digestCall === 1) return json(initialSummary)
        if (digestCall === 2) {
          // Slow response triggered by quietDigestTick=1 before deliverNow finishes
          return new Promise<Response>((resolve) => { releaseStale = resolve })
        }
        if (digestCall === 3) return json(emptySummary)
        // Call 4: transient 500 error during refresh
        return json({ error: 'temporary failure' }, 500)
      }
      return json({}, 404)
    }))

    const user = userEvent.setup()
    const { rerenderTick } = show({ quietDigestTick: 0 })

    expect(await screen.findByText('2 updates waiting for the morning digest')).toBeInTheDocument()

    // Trigger a slow tick refresh (call #2)
    rerenderTick(1)
    await waitFor(() => expect(releaseStale).toBeTypeOf('function'))

    // While call #2 is still in flight, user clicks Deliver now -> call #3 returns pendingCount: 0
    await user.click(screen.getByRole('button', { name: 'Deliver now' }))
    expect(await screen.findByText('Delivered 2 buffered updates.')).toBeInTheDocument()
    expect(await screen.findByText('No updates waiting')).toBeInTheDocument()

    // Now the stale call #2 finally resolves with pendingCount: 2 — must be ignored!
    releaseStale(new Response(JSON.stringify(initialSummary), { status: 200, headers: { 'content-type': 'application/json' } }))
    await waitFor(() => expect(digestCall).toBe(3))
    // Give microtasks a chance to flush
    await Promise.resolve()
    expect(screen.getByText('No updates waiting')).toBeInTheDocument()
    expect(screen.getByText('Delivered 2 buffered updates.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Deliver now' })).toBeNull()

    // Transient 500 on call #4 must NOT wipe the Quiet Hours status panel
    rerenderTick(2)
    await waitFor(() => expect(digestCall).toBe(4))
    await Promise.resolve()
    expect(screen.getByText('Timezone: America/Los_Angeles')).toBeInTheDocument()
    expect(screen.getByText('No updates waiting')).toBeInTheDocument()
  })

  it('defaults local model concurrency to 1 (Recommended), saves changes, and refreshes /api/llm-queue', async () => {
    let concurrency = 1
    let queueSnapshot: LlmQueueSnapshot = {
      concurrency: 1,
      endpoints: [
        {
          key: 'local:loopback:11434',
          active: 1,
          queued: 1,
          byPriority: { interactive: 0, background: 0, routine: 1, low: 0 },
        },
      ],
    }

    const calls = gateway(view(), {
      'GET /api/llm-queue': () => ({ body: queueSnapshot }),
      'PUT /api/settings': (b) => {
        concurrency = Number(b.localLlmConcurrency)
        queueSnapshot = {
          concurrency,
          endpoints: [
            {
              key: 'local:loopback:11434',
              active: 2,
              queued: 0,
              byPriority: { interactive: 0, background: 0, routine: 0, low: 0 },
            },
          ],
        }
        return { body: view({ localLlmConcurrency: concurrency }, { localLlmConcurrency: 'saved' }) }
      },
    })

    const user = userEvent.setup()
    show()

    const select = (await screen.findByLabelText('Local model concurrency')) as HTMLSelectElement
    expect(select.value).toBe('1')
    expect(select.options[select.selectedIndex]!.textContent).toBe('1 (Recommended)')
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['1', '2', '4', '8', '0'])
    expect(screen.getByText('Local queue: 1 active · 1 waiting')).toBeInTheDocument()
    expect(screen.getByText(/Applies to local endpoints \(Ollama, localhost, LAN\)/)).toBeInTheDocument()

    const initialQueueCalls = calls.filter((c) => c.method === 'GET' && c.path === '/api/llm-queue').length
    expect(initialQueueCalls).toBe(1)

    await user.selectOptions(select, '2')

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/settings',
        body: { localLlmConcurrency: 2 },
      })
    })
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/llm-queue').length).toBe(2)
    })
    expect(select.value).toBe('2')
    expect(await screen.findByText('Local queue: 2 active')).toBeInTheDocument()
  })

  it('displays custom local concurrency value (e.g. 3) accurately and disables selector when env-locked', async () => {
    gateway(
      view({ localLlmConcurrency: 3 }, { localLlmConcurrency: 'env' }),
      {
        'GET /api/llm-queue': () => ({ body: { concurrency: 3, endpoints: [] } satisfies LlmQueueSnapshot }),
      },
    )

    show()

    const select = (await screen.findByLabelText('Local model concurrency')) as HTMLSelectElement
    expect(select.value).toBe('3')
    expect(select.options[select.selectedIndex]!.textContent).toBe('3 concurrent')
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['1', '2', '3', '4', '8', '0'])
    expect(select).toBeDisabled()
    expect(screen.getByText(/OPENSUPERBOT_LOCAL_LLM_CONCURRENCY; change it there/)).toBeInTheDocument()
    expect(screen.queryByText(/Local queue:/)).toBeNull()
  })

  it('renders live local queue status pill aggregated across endpoints in English and Chinese', async () => {
    const busySnapshot: LlmQueueSnapshot = {
      concurrency: 1,
      endpoints: [
        {
          key: 'local:loopback:11434',
          active: 1,
          queued: 1,
          byPriority: { interactive: 1, background: 0, routine: 0, low: 0 },
        },
        {
          key: 'local:lan:192.168.1.50:8000',
          active: 0,
          queued: 1,
          byPriority: { interactive: 0, background: 0, routine: 1, low: 0 },
        },
      ],
    }

    gateway(view({ localLlmConcurrency: 1 }), {
      'GET /api/llm-queue': () => ({ body: busySnapshot }),
    })

    show()
    expect(await screen.findByText('Local queue: 1 active · 2 waiting')).toBeInTheDocument()

    cleanup()
    gateway(view({ localLlmConcurrency: 1 }), {
      'GET /api/llm-queue': () => ({ body: busySnapshot }),
    })
    show({ lang: 'zh-CN' })
    expect(await screen.findByText('本地队列：1 运行中 · 2 排队中')).toBeInTheDocument()
    expect(screen.getByLabelText('本地模型并发上限')).toBeInTheDocument()
  })

  it('copies redacted diagnostics summary (with desktop version when in app) and downloads JSON bundle in English and Chinese', async () => {
    const sampleDiagnostics = {
      generatedAt: '2026-11-26T12:00:00.000Z',
      summaryText: 'OpenSuperBot Diagnostics (2026-11-26T12:00:00.000Z)\nGateway: 0.9.0 · Schema v28',
      app: {
        gatewayVersion: '0.9.0',
        schemaVersion: 28,
        port: 4748,
        dataDir: '~/.opensuperbot',
        logFile: 'stdout',
        runtime: { node: '24.14.0', platform: 'darwin', arch: 'arm64', release: '25.5.0' },
      },
      subsystems: {
        computersMode: 'local',
        browserStatus: 'found (system)',
        localLlmQueue: { maxConcurrency: 1, active: 0, queued: 0 },
        mcpServers: [{ name: 'GitHub', transport: 'http', policy: 'default-write', enabled: true }],
        connectors: [{ provider: 'gmail', status: 'active' }],
        counts: { bots: 2, threads: 2, routines: 1, wikiPages: 3, pendingApprovals: 0, runningBackgroundTasks: 0 },
        recentActionErrors24h: [],
      },
      recentLogs: { source: 'stdout', lineCount: 0, lines: [] },
    }

    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const createdBlobs: Blob[] = []
    const createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob)
      return 'blob:osb-diag-test'
    })
    const revokeObjectURL = vi.fn()
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    const clickedDownloads: Array<{ download: string; href: string }> = []
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedDownloads.push({ download: this.download, href: this.href })
    })

    try {
      vi.stubGlobal('opensuperbot', {
        info: vi.fn(async () => ({ version: '0.9.0', platform: 'darwin', electron: '44.9.3' })),
        loginItem: { get: vi.fn(async () => ({ supported: true, enabled: false })), set: vi.fn() },
      })
      const calls = gateway(view(), {
        'GET /api/diagnostics': () => ({ body: sampleDiagnostics }),
      })

      const user = userEvent.setup()
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      })
      show()

      expect(await screen.findByText('API keys, tokens, and your OS username are redacted automatically. Chat messages and documents are never included.')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
      const copied = String((writeText.mock.calls[0] as unknown as [string])[0])
      expect(copied).toContain('Desktop: 0.9.0 (Electron 44.9.3)')
      expect(copied).toContain('OpenSuperBot Diagnostics (2026-11-26T12:00:00.000Z)')
      expect(await screen.findByText('Copied redacted diagnostics summary')).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Download bundle (.json)' }))
      await waitFor(() => expect(clickedDownloads).toHaveLength(1))
      expect(clickedDownloads[0]!.download).toMatch(/^opensuperbot-diagnostics-\d{8}-\d{6}\.json$/)
      expect(clickedDownloads[0]!.href).toBe('blob:osb-diag-test')
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:osb-diag-test')
      expect(await screen.findByText('Downloaded redacted diagnostics bundle')).toBeInTheDocument()

      const parsedBundle = JSON.parse(await createdBlobs[0]!.text()) as Record<string, unknown>
      expect(parsedBundle.desktop).toEqual({ version: '0.9.0', electron: '44.9.3' })
      expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/diagnostics')).toHaveLength(2)

      // Verify Chinese rendering and error/SignedOut handling
      cleanup()
      vi.stubGlobal('opensuperbot', undefined)
      let failStatus = 500
      gateway(view(), {
        'GET /api/diagnostics': () => ({ status: failStatus, body: { error: 'boom' } }),
      })
      const zhProps = show({ lang: 'zh-CN' })
      expect(await screen.findByText('已自动隐去 API 密钥、令牌与系统用户名，绝不包含任何聊天或文档内容。')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '下载诊断包 (.json)' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: '复制诊断摘要' }))
      expect(await screen.findByText('导出诊断信息失败')).toBeInTheDocument()

      failStatus = 401
      await user.click(screen.getByRole('button', { name: '复制诊断摘要' }))
      await waitFor(() => expect(zhProps.onSignedOut).toHaveBeenCalledTimes(1))

      // Verify unmount while fetchDiagnostics is in-flight skips clipboard and DOM download side effects
      cleanup()
      writeText.mockClear()
      createObjectURL.mockClear()
      clickedDownloads.length = 0
      let resolvePendingDiag!: (res: Response) => void
      gateway(view(), {
        'GET /api/diagnostics': () => ({ body: sampleDiagnostics }),
      })
      const baseFetch = globalThis.fetch
      vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
        if (path === '/api/diagnostics') {
          return new Promise<Response>((resolve) => { resolvePendingDiag = resolve })
        }
        return baseFetch(path, init)
      }))

      const unmountCopy = render(
        <I18nProvider lang="en">
          <SettingsDialog
            llms={llms}
            providers={providers}
            browser={null}
            language=""
            theme="dark"
            onLanguage={vi.fn()}
            onTheme={vi.fn()}
            onBrowser={vi.fn()}
            onModels={vi.fn()}
            onWizard={vi.fn()}
            onSignedOut={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      )
      await user.click(await screen.findByRole('button', { name: 'Copy diagnostics' }))
      unmountCopy.unmount()
      resolvePendingDiag(new Response(JSON.stringify(sampleDiagnostics), { status: 200, headers: { 'content-type': 'application/json' } }))
      await new Promise((r) => setTimeout(r, 10))
      expect(writeText).not.toHaveBeenCalled()

      const unmountDownload = render(
        <I18nProvider lang="en">
          <SettingsDialog
            llms={llms}
            providers={providers}
            browser={null}
            language=""
            theme="dark"
            onLanguage={vi.fn()}
            onTheme={vi.fn()}
            onBrowser={vi.fn()}
            onModels={vi.fn()}
            onWizard={vi.fn()}
            onSignedOut={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      )
      await user.click(await screen.findByRole('button', { name: 'Download bundle (.json)' }))
      unmountDownload.unmount()
      resolvePendingDiag(new Response(JSON.stringify(sampleDiagnostics), { status: 200, headers: { 'content-type': 'application/json' } }))
      await new Promise((r) => setTimeout(r, 10))
      expect(createObjectURL).not.toHaveBeenCalled()
      expect(clickedDownloads).toHaveLength(0)
    } finally {
      clickSpy.mockRestore()
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  it('loads personal profile, inserts template when empty, enforces character limit, and saves via PUT /api/profile', async () => {
    let savedProfile = ''
    const calls = gateway(view(), {
      'GET /api/profile': () => ({ body: { content: savedProfile, updatedAt: savedProfile ? 1000 : null, maxChars: 4000 } }),
      'PUT /api/profile': (b) => {
        savedProfile = String(b.content ?? '')
        return { body: { content: savedProfile, updatedAt: 2000, maxChars: 4000 } }
      },
    })

    const user = userEvent.setup()
    show()

    const textarea = (await screen.findByRole('textbox', { name: 'Personal profile (profile.md)' })) as HTMLTextAreaElement
    expect(textarea.value).toBe('')
    expect(screen.getByText('0 / 4,000')).toBeInTheDocument()

    const saveBtn = screen.getByRole('button', { name: 'Save profile' })
    expect(saveBtn).toBeDisabled()

    // Insert template when empty
    const templateBtn = screen.getByRole('button', { name: 'Insert template' })
    await user.click(templateBtn)
    expect(textarea.value).toContain('## Role & Context')
    expect(textarea.value).toContain('## Communication & Output Style')
    expect(textarea.value).toContain('## Current Priorities')
    expect(textarea.value).toContain('## Working Habits')
    expect(screen.queryByRole('button', { name: 'Insert template' })).toBeNull()
    expect(saveBtn).toBeEnabled()

    // Over-limit text disables save and shows alert
    fireEvent.change(textarea, { target: { value: 'a'.repeat(4001) } })
    expect(screen.getByText('4,001 / 4,000')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Profile must be at most 4000 characters.')
    expect(saveBtn).toBeDisabled()

    // CRLF at exact normalized limit stays valid
    fireEvent.change(textarea, { target: { value: `${'a'.repeat(3999)}\r\n` } })
    expect(screen.getByText('4,000 / 4,000')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(saveBtn).toBeEnabled()

    // Save valid profile
    fireEvent.change(textarea, { target: { value: '## Role & Context\n- Product lead, conclusion first.' } })
    await user.click(saveBtn)

    expect(await screen.findByText('Saved to profile.md.')).toBeInTheDocument()
    expect(calls).toContainEqual({
      method: 'PUT',
      path: '/api/profile',
      body: { content: '## Role & Context\n- Product lead, conclusion first.' },
    })
    expect(saveBtn).toBeDisabled()
  })

  it('reviews suggestions from recent chats without auto-saving, applies to editor before saving, handles no-changes/errors, and speaks Chinese', async () => {
    let savedProfile = '## Role & Context\n- Founder'
    let suggestReply: () => { status?: number; body: unknown } = () => ({
      body: {
        draft: '## Role & Context\n- Founder\n\n## Communication & Output Style\n- Conclusion first, concise bullets.',
        changes: ['Added communication preference: conclusion first'],
        hasChanges: true,
        sampledMessages: 14,
      },
    })

    const calls = gateway(view(), {
      'GET /api/profile': () => ({ body: { content: savedProfile, updatedAt: 1000, maxChars: 4000 } }),
      'POST /api/profile/suggest': () => suggestReply(),
      'PUT /api/profile': (b) => {
        savedProfile = String(b.content ?? '')
        return { body: { content: savedProfile, updatedAt: 2000, maxChars: 4000 } }
      },
    })

    const user = userEvent.setup()
    show()

    const textarea = (await screen.findByRole('textbox', { name: 'Personal profile (profile.md)' })) as HTMLTextAreaElement
    expect(textarea.value).toBe('## Role & Context\n- Founder')

    // Generate suggestion -> must NOT auto-save
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByText('Suggested profile update (not saved yet)')).toBeInTheDocument()
    expect(screen.getByText('Added communication preference: conclusion first')).toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/profile/suggest')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'PUT' && c.path === '/api/profile')).toHaveLength(0)

    // Dismiss hides review panel without modifying editor
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Suggested profile update (not saved yet)')).toBeNull()
    expect(textarea.value).toBe('## Role & Context\n- Founder')

    // Suggest again and Apply to editor -> still does NOT auto-save until Save profile is clicked
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByText('Suggested profile update (not saved yet)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Apply to editor' }))

    expect(screen.queryByText('Suggested profile update (not saved yet)')).toBeNull()
    expect(textarea.value).toContain('Conclusion first, concise bullets.')
    expect(calls.filter((c) => c.method === 'PUT' && c.path === '/api/profile')).toHaveLength(0)

    const saveBtn = screen.getByRole('button', { name: 'Save profile' })
    expect(saveBtn).toBeEnabled()
    await user.click(saveBtn)
    expect(await screen.findByText('Saved to profile.md.')).toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'PUT' && c.path === '/api/profile')).toHaveLength(1)

    // hasChanges: false feedback
    suggestReply = () => ({
      body: { draft: savedProfile, changes: [], hasChanges: false, sampledMessages: 3 },
    })
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByText('No new profile updates found in recent clean chats.')).toBeInTheDocument()

    // Suggestion failure feedback
    suggestReply = () => ({ status: 502, body: { error: 'llm unavailable', code: 'profile_suggest_failed' } })
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not generate a profile suggestion')

    // Chinese rendering + template + SignedOut handling
    cleanup()
    let zhSuggestStatus = 200
    gateway(view(), {
      'GET /api/profile': () => ({ body: { content: '', updatedAt: null, maxChars: 4000 } }),
      'POST /api/profile/suggest': () => (
        zhSuggestStatus === 401
          ? { status: 401, body: { error: 'sign in' } }
          : { body: { draft: '', changes: [], hasChanges: false, sampledMessages: 0 } }
      ),
    })
    const zhProps = show({ lang: 'zh-CN' })

    const zhTextarea = (await screen.findByRole('textbox', { name: '个人工作画像 (profile.md)' })) as HTMLTextAreaElement
    expect(screen.getByRole('heading', { name: '个人工作画像' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '填入参考模板' }))
    expect(zhTextarea.value).toContain('## 身份与职责')
    expect(zhTextarea.value).toContain('## 沟通与输出偏好')
    expect(zhTextarea.value).toContain('## 当前关注重点')
    expect(zhTextarea.value).toContain('## 工作习惯')
    expect(screen.getByRole('button', { name: '保存画像' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '从近期对话整理建议' }))
    expect(await screen.findByText('近期干净对话中暂无新的画像补充建议。')).toBeInTheDocument()

    zhSuggestStatus = 401
    await user.click(screen.getByRole('button', { name: '从近期对话整理建议' }))
    await waitFor(() => expect(zhProps.onSignedOut).toHaveBeenCalledTimes(1))
  })

  it('refreshes personal profile on profileTick when clean, preserves dirty drafts, and hides section on 404', async () => {
    let serverContent = 'Initial profile'
    gateway(view(), {
      'GET /api/profile': () => ({ body: { content: serverContent, updatedAt: 1000, maxChars: 4000 } }),
    })

    const user = userEvent.setup()
    const { rerenderProfileTick } = show({ profileTick: 0 })

    const textarea = (await screen.findByRole('textbox', { name: 'Personal profile (profile.md)' })) as HTMLTextAreaElement
    expect(textarea.value).toBe('Initial profile')

    // Clean state -> profileTick updates editor
    serverContent = 'Updated from another tab'
    rerenderProfileTick(1)
    await waitFor(() => {
      expect(textarea.value).toBe('Updated from another tab')
    })

    // Dirty state -> profileTick preserves local edits
    await user.type(textarea, '\nMy unsaved preference')
    expect(textarea.value).toBe('Updated from another tab\nMy unsaved preference')
    serverContent = 'Remote update while editing'
    rerenderProfileTick(2)
    await new Promise((r) => setTimeout(r, 20))
    expect(textarea.value).toBe('Updated from another tab\nMy unsaved preference')
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()

    // Older gateway returning 404 on /api/profile degrades gracefully without failing Settings
    cleanup()
    gateway(view(), {
      'GET /api/profile': () => ({ status: 404, body: {} }),
    })
    show()
    expect(await screen.findByText(/Default: DeepSeek · deepseek-flash/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Personal profile' })).toBeNull()
  })

  it('C2: locks profile editor on initial non-404 GET /api/profile failure until Retry succeeds', async () => {
    let failProfile = true
    const calls = gateway(view(), {
      'GET /api/profile': () => (
        failProfile
          ? { status: 500, body: { error: 'disk read error' } }
          : { body: { content: 'Existing saved profile', updatedAt: 1000, maxChars: 4000 } }
      ),
    })

    const user = userEvent.setup()
    show()

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load profile.md')
    const textarea = screen.getByRole('textbox', { name: 'Personal profile (profile.md)' }) as HTMLTextAreaElement
    expect(textarea).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Insert template' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Suggest from recent chats' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled()

    const retryBtn = screen.getByRole('button', { name: 'Retry' })
    failProfile = false
    await user.click(retryBtn)

    await waitFor(() => expect(textarea.value).toBe('Existing saved profile'))
    expect(textarea).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Suggest from recent chats' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/profile')).toHaveLength(2)
  })

  it('I8: prevents in-flight GET from clobbering edits, clears stale suggestions on remote update, skips tick while suggesting, and aborts suggestion on unmount', async () => {
    let profileGetCount = 0
    let resolveInFlightGet!: (res: Response) => void
    let capturedSuggestSignal: AbortSignal | undefined
    let resolveInFlightSuggest!: (res: Response) => void
    let serverContent = 'Initial profile'
    let holdNextGet = false
    let holdNextSuggest = false

    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET' && path === '/api/settings') return Promise.resolve(json(view()))
      if (method === 'GET' && path === '/api/setup') return Promise.resolve(json(setup))
      if (method === 'GET' && path === '/api/about') return Promise.resolve(json(about))
      if (method === 'GET' && path === '/api/profile') {
        profileGetCount += 1
        if (holdNextGet) {
          holdNextGet = false
          return new Promise<Response>((resolve) => { resolveInFlightGet = resolve })
        }
        return Promise.resolve(json({ content: serverContent, updatedAt: 1000 + profileGetCount, maxChars: 4000 }))
      }
      if (method === 'POST' && path === '/api/profile/suggest') {
        capturedSuggestSignal = init?.signal ?? undefined
        if (holdNextSuggest) {
          holdNextSuggest = false
          return new Promise<Response>((resolve) => { resolveInFlightSuggest = resolve })
        }
        return Promise.resolve(json({
          draft: 'Initial profile\n- Suggested addition',
          changes: ['Added preference'],
          hasChanges: true,
          sampledMessages: 5,
        }))
      }
      return Promise.resolve(json({}, 404))
    }))

    const user = userEvent.setup()
    const { rerenderProfileTick, unmount } = show({ profileTick: 0 })

    const textarea = (await screen.findByRole('textbox', { name: 'Personal profile (profile.md)' })) as HTMLTextAreaElement
    expect(textarea.value).toBe('Initial profile')

    // 1. Open a suggestion, then receive a remote profileTick with different content -> clears stale suggestion
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByText('Suggested profile update (not saved yet)')).toBeInTheDocument()

    serverContent = 'Remote newer profile'
    rerenderProfileTick(1, 2000)
    await waitFor(() => expect(textarea.value).toBe('Remote newer profile'))
    expect(screen.queryByText('Suggested profile update (not saved yet)')).toBeNull()

    // 2. Start an in-flight GET via profileTick, then edit locally BEFORE it resolves -> edit must win
    holdNextGet = true
    rerenderProfileTick(2, 2001)
    await waitFor(() => expect(resolveInFlightGet).toBeTypeOf('function'))
    fireEvent.change(textarea, { target: { value: 'Remote newer profile\nLocal edit before GET resolves' } })
    resolveInFlightGet(json({ content: 'Stale remote response', updatedAt: 2001, maxChars: 4000 }))
    await new Promise((r) => setTimeout(r, 15))
    expect(textarea.value).toBe('Remote newer profile\nLocal edit before GET resolves')

    // Reset to clean state matching server so we can test suggestion + unmount abort
    fireEvent.change(textarea, { target: { value: 'Remote newer profile' } })

    // 3. While suggestion is in-flight: profileTick skips GET, and unmounting aborts AbortSignal
    holdNextSuggest = true
    const getsBeforeSuggest = profileGetCount
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    await waitFor(() => expect(capturedSuggestSignal).toBeDefined())
    expect(capturedSuggestSignal?.aborted).toBe(false)

    rerenderProfileTick(3, 2002)
    await new Promise((r) => setTimeout(r, 15))
    expect(profileGetCount).toBe(getsBeforeSuggest)

    unmount()
    expect(capturedSuggestSignal?.aborted).toBe(true)
    resolveInFlightSuggest(json({ draft: '', changes: [], hasChanges: false, sampledMessages: 0 }))
    await new Promise((r) => setTimeout(r, 10))
  })

  it('M3: disables suggest in demo mode, surfaces busy/demo error copy, and skips self-echo profileTick after save', async () => {
    // 1. Demo mode disables Suggest and shows demo hint
    gateway(view({ model: 'stub', provider: '' }))
    const demoRender = show()
    const demoSuggestBtn = await screen.findByRole('button', { name: 'Suggest from recent chats' })
    expect(demoSuggestBtn).toBeDisabled()
    expect(screen.getByText('Connect a real AI model to generate profile suggestions.')).toBeInTheDocument()
    demoRender.unmount()

    // 2. Specific 409 profile_suggest_busy & profile_suggest_demo_unsupported error copy + self-echo skip
    let savedProfile = 'Initial'
    let savedUpdatedAt = 1000
    let suggestReply: () => { status?: number; body: unknown } = () => ({
      status: 409,
      body: { error: 'busy', code: 'profile_suggest_busy' },
    })

    const calls = gateway(view(), {
      'GET /api/profile': () => ({ body: { content: savedProfile, updatedAt: savedUpdatedAt, maxChars: 4000 } }),
      'PUT /api/profile': (b) => {
        savedProfile = String(b.content ?? '')
        savedUpdatedAt = 2000
        return { body: { content: savedProfile, updatedAt: savedUpdatedAt, maxChars: 4000 } }
      },
      'POST /api/profile/suggest': () => suggestReply(),
    })

    const user = userEvent.setup()
    const { rerenderProfileTick } = show({ profileTick: 0 })

    const textarea = (await screen.findByRole('textbox', { name: 'Personal profile (profile.md)' })) as HTMLTextAreaElement
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('A profile suggestion is already running — try again in a moment.')

    suggestReply = () => ({ status: 400, body: { error: 'demo', code: 'profile_suggest_demo_unsupported' } })
    await user.click(screen.getByRole('button', { name: 'Suggest from recent chats' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Connect a real AI model to generate profile suggestions.')

    // Save -> returns updatedAt: 2000
    fireEvent.change(textarea, { target: { value: 'Saved locally' } })
    await user.click(screen.getByRole('button', { name: 'Save profile' }))
    expect(await screen.findByText('Saved to profile.md.')).toBeInTheDocument()

    const getsAfterSave = calls.filter((c) => c.method === 'GET' && c.path === '/api/profile').length
    // Self-echo tick with updatedAt === 2000 must skip redundant GET
    rerenderProfileTick(1, 2000)
    await new Promise((r) => setTimeout(r, 15))
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/profile')).toHaveLength(getsAfterSave)

    // True remote update with updatedAt === 3000 must refresh
    savedProfile = 'Saved from another tab'
    savedUpdatedAt = 3000
    rerenderProfileTick(2, 3000)
    await waitFor(() => expect(textarea.value).toBe('Saved from another tab'))
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/profile')).toHaveLength(getsAfterSave + 1)
  })

  it('shows dynamic recommended concurrency from Hardware Autopilot, applies one-click recommendation, and respects env lock', async () => {
    const highReport: HardwareAutopilotReport = {
      detectedAt: '2026-11-29T12:00:00.000Z',
      hardware: {
        platform: 'darwin',
        arch: 'arm64',
        cpuModel: 'Apple M4 Pro',
        cpuCores: 14,
        totalRamGiB: 36,
        memoryKind: 'unified',
        effectiveVramGiB: 27,
        gpus: [{ name: 'Apple M4 Pro', vendor: 'apple', vramGiB: null, unified: true }],
      },
      ollama: {
        status: 'running',
        origin: 'http://localhost:11434',
        version: '0.13.1',
        versionWarning: null,
        installedModels: [],
      },
      recommendation: {
        tier: 'high',
        preferCloud: false,
        recommendedConcurrency: 2,
        primaryModelId: 'qwen3:30b-a3b',
        models: [],
      },
      localLlm: {
        currentConcurrency: 1,
        locked: false,
      },
    }

    let concurrency = 1
    let queueSnapshot: LlmQueueSnapshot = { concurrency: 1, endpoints: [] }

    const calls = gateway(view({ localLlmConcurrency: 1 }), {
      'GET /api/hardware/autopilot': () => ({ body: highReport }),
      'GET /api/llm-queue': () => ({ body: queueSnapshot }),
      'PUT /api/settings': (b) => {
        concurrency = Number(b.localLlmConcurrency)
        queueSnapshot = {
          concurrency,
          endpoints: [
            {
              key: 'local:loopback:11434',
              active: 2,
              queued: 0,
              byPriority: { interactive: 2, background: 0, routine: 0, low: 0 },
            },
          ],
        }
        return { body: view({ localLlmConcurrency: concurrency }, { localLlmConcurrency: 'saved' }) }
      },
    })

    const user = userEvent.setup()
    show()

    const select = (await screen.findByLabelText('Local model concurrency')) as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      '1 concurrent',
      '2 concurrent (Recommended)',
      '4 concurrent',
      '8 concurrent',
      'Unlimited',
    ])
    expect(screen.getByText('This machine: Apple M4 Pro · 36 GB unified memory · Recommended concurrency: 2')).toBeInTheDocument()

    const applyBtn = screen.getByRole('button', { name: 'Apply recommended (2)' })
    await user.click(applyBtn)

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: 'PUT',
        path: '/api/settings',
        body: { localLlmConcurrency: 2 },
      })
    })
    await waitFor(() => {
      expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/llm-queue').length).toBe(2)
    })
    expect(select.value).toBe('2')
    expect(screen.queryByRole('button', { name: 'Apply recommended (2)' })).toBeNull()
    expect(await screen.findByText('Local queue: 2 active')).toBeInTheDocument()

    // Env-locked concurrency hides the Apply button and keeps selector disabled (workstation tier -> 4)
    cleanup()
    const workstationReport: HardwareAutopilotReport = {
      ...highReport,
      hardware: {
        platform: 'linux',
        arch: 'x64',
        cpuModel: 'AMD EPYC',
        cpuCores: 32,
        totalRamGiB: 128,
        memoryKind: 'discrete_gpu',
        effectiveVramGiB: 48,
        gpus: [{ name: 'NVIDIA RTX 6000 Ada', vendor: 'nvidia', vramGiB: 48, unified: false }],
      },
      recommendation: {
        ...highReport.recommendation,
        tier: 'workstation',
        recommendedConcurrency: 4,
      },
      localLlm: {
        currentConcurrency: 1,
        locked: true,
      },
    }
    gateway(view({ localLlmConcurrency: 1 }, { localLlmConcurrency: 'env' }), {
      'GET /api/hardware/autopilot': () => ({ body: workstationReport }),
    })
    show({ lang: 'zh-CN' })

    const zhSelect = (await screen.findByLabelText('本地模型并发上限')) as HTMLSelectElement
    expect(zhSelect).toBeDisabled()
    expect(Array.from(zhSelect.options).map((o) => o.textContent)).toEqual([
      '1 并发',
      '2 并发',
      '4 并发（推荐）',
      '8 并发',
      '不限制',
    ])
    expect(screen.getByText('本机探测：NVIDIA RTX 6000 Ada · 48 GB 显存 · 推荐并发：4')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /应用推荐并发/ })).toBeNull()
  })

  it('falls back silently on 404 from /api/hardware/autopilot and calls onSignedOut on 401', async () => {
    gateway(view({ localLlmConcurrency: 1 }))
    show()
    const select = (await screen.findByLabelText('Local model concurrency')) as HTMLSelectElement
    expect(select.options[0]!.textContent).toBe('1 (Recommended)')
    expect(screen.queryByText(/This machine:/)).toBeNull()

    cleanup()
    gateway(view(), {
      'GET /api/hardware/autopilot': () => ({ status: 401, body: { error: 'unauthorized' } }),
    })
    const p = show()
    await waitFor(() => expect(p.onSignedOut).toHaveBeenCalledTimes(1))
  })

  it('renders Settings immediately while GET /api/hardware/autopilot is still pending, updates when it resolves, and aborts on unmount', async () => {
    const highReport: HardwareAutopilotReport = {
      detectedAt: '2026-11-29T12:00:00.000Z',
      hardware: {
        platform: 'darwin',
        arch: 'arm64',
        cpuModel: 'Apple M4 Pro',
        cpuCores: 14,
        totalRamGiB: 36,
        memoryKind: 'unified',
        effectiveVramGiB: 27,
        gpus: [{ name: 'Apple M4 Pro', vendor: 'apple', vramGiB: null, unified: true }],
      },
      ollama: {
        status: 'running',
        origin: 'http://localhost:11434',
        version: '0.13.1',
        versionWarning: null,
        installedModels: [],
      },
      recommendation: {
        tier: 'high',
        preferCloud: false,
        recommendedConcurrency: 2,
        primaryModelId: 'qwen3:30b-a3b',
        models: [],
      },
      localLlm: {
        currentConcurrency: 1,
        locked: false,
      },
    }

    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

    let resolveAutopilot!: (res: Response) => void
    let autopilotSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
      if (path === '/api/settings') return Promise.resolve(json(view({ localLlmConcurrency: 1 })))
      if (path === '/api/setup') return Promise.resolve(json(setup))
      if (path === '/api/about') return Promise.resolve(json(about))
      if (path === '/api/profile') return Promise.resolve(json({ content: '', updatedAt: null, maxChars: 4000 }))
      if (path === '/api/hardware/autopilot') {
        autopilotSignal = init?.signal ?? undefined
        return new Promise<Response>((resolve) => { resolveAutopilot = resolve })
      }
      return Promise.resolve(json({}, 404))
    }))

    show()

    // Core settings render immediately while /api/hardware/autopilot is still pending
    const select = (await screen.findByLabelText('Local model concurrency')) as HTMLSelectElement
    expect(screen.getByText(/Default: DeepSeek · deepseek-flash/)).toBeInTheDocument()
    expect(select.options[0]!.textContent).toBe('1 (Recommended)')
    expect(screen.queryByText(/This machine:/)).toBeNull()
    expect(autopilotSignal?.aborted).toBe(false)

    // Resolving /api/hardware/autopilot later progressively enhances the concurrency recommendation
    resolveAutopilot(json(highReport))
    expect(
      await screen.findByText('This machine: Apple M4 Pro · 36 GB unified memory · Recommended concurrency: 2'),
    ).toBeInTheDocument()
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      '1 concurrent',
      '2 concurrent (Recommended)',
      '4 concurrent',
      '8 concurrent',
      'Unlimited',
    ])
    expect(screen.getByRole('button', { name: 'Apply recommended (2)' })).toBeInTheDocument()

    // Unmounting while a pending /api/hardware/autopilot request is in flight aborts its signal cleanly
    cleanup()
    let pendingSignal: AbortSignal | undefined
    let rejectPending!: (err: unknown) => void
    vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
      if (path === '/api/settings') return Promise.resolve(json(view({ localLlmConcurrency: 1 })))
      if (path === '/api/setup') return Promise.resolve(json(setup))
      if (path === '/api/about') return Promise.resolve(json(about))
      if (path === '/api/profile') return Promise.resolve(json({ content: '', updatedAt: null, maxChars: 4000 }))
      if (path === '/api/hardware/autopilot') {
        pendingSignal = init?.signal ?? undefined
        return new Promise<Response>((_resolve, reject) => { rejectPending = reject })
      }
      return Promise.resolve(json({}, 404))
    }))

    const pendingView = show()
    expect(await screen.findByLabelText('Local model concurrency')).toBeInTheDocument()
    expect(pendingSignal?.aborted).toBe(false)
    pendingView.unmount()
    expect(pendingSignal?.aborted).toBe(true)
    rejectPending(new DOMException('Aborted', 'AbortError'))
    await Promise.resolve()
    expect(pendingView.onSignedOut).not.toHaveBeenCalled()
  })
})
