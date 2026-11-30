import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTurn } from '../src/agent.js'
import { applyApprovalEdit } from '../src/approval-edit.js'
import { getApproval } from '../src/approvals.js'
import { createFakeComputer } from '../src/computer.js'
import { ensureDmThread, getBotDesktopAx, listMessages, openDb, setBotDesktopAx, upsertBot } from '../src/db.js'
import {
  MACOS_JXA_SCRIPT,
  WINDOWS_PS_SCRIPT,
  checkBlockedDesktopApp,
  createDesktopAxDriver,
  createDesktopFocusManager,
  evaluateDesktopAxGuardrail,
  formatDesktopAxApprovalText,
  isAppInAllowlist,
  isFrozenDesktopAxGuardrailExecution,
  normalizeAllowedDesktopApps,
  parseDesktopPressInput,
  type DesktopAxDriver,
  type DesktopAxFrontmostApp,
  type DesktopAxRunningApp,
  type ExecWithStdinInput,
  type FrozenDesktopAxGuardrailExecution,
} from '../src/desktop-ax.js'
import type { GatewayEvent } from '../src/hub.js'
import type { ChatMsg, LLM, ToolCall, ToolDef } from '../src/llm.js'
import { createPool } from '../src/pool.js'
import { createApp } from '../src/server.js'

function jsonReq(body: unknown, method = 'POST'): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakePool() {
  const dir = mkdtempSync(join(tmpdir(), 'osb-desktop-ax-'))
  tempDirs.push(dir)
  return createPool({
    dataDir: dir,
    makeComputer: async () => createFakeComputer(),
  })
}

function scriptedLlm(
  steps: Array<{ content?: string | null; toolCalls?: ToolCall[] }>,
): LLM & { seenMessages: ChatMsg[][]; seenTools: ToolDef[][] } {
  const seenMessages: ChatMsg[][] = []
  const seenTools: ToolDef[][] = []
  let idx = 0
  return {
    seenMessages,
    seenTools,
    async chat(messages, tools) {
      seenMessages.push(messages.map((m) => ({ ...m })))
      seenTools.push([...tools])
      const step = steps[idx++] ?? { content: 'Done.' }
      const toolCalls = step.toolCalls ?? []
      const content = step.content ?? (toolCalls.length > 0 ? null : 'Done.')
      return {
        content,
        toolCalls,
        raw: toolCalls.length
          ? {
              role: 'assistant',
              content,
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              })),
            }
          : { role: 'assistant', content: content ?? '' },
      }
    },
  }
}

function createMockDriver(opts?: {
  platform?: string
  available?: boolean
  writeSupported?: boolean
  whyCode?: 'platform_unsupported' | 'mac_accessibility_permission_required' | 'windows_read_only' | null
  frontmost?: DesktopAxFrontmostApp | null
  runningApps?: DesktopAxRunningApp[]
}) {
  const state = {
    platform: opts?.platform ?? 'darwin',
    available: opts?.available ?? true,
    writeSupported: opts?.writeSupported ?? true,
    whyCode: opts?.whyCode ?? null,
    frontmost: opts?.frontmost ?? ({ name: 'Notes', bundleId: 'com.apple.Notes' } as DesktopAxFrontmostApp | null),
    runningApps:
      opts?.runningApps ??
      ([
        { name: 'Notes', bundleId: 'com.apple.Notes', blocked: false, blockCategory: null, frontmost: true },
        { name: 'Finder', bundleId: 'com.apple.finder', blocked: false, blockCategory: null, frontmost: false },
        {
          name: 'Google Chrome',
          bundleId: 'com.google.Chrome',
          blocked: true,
          blockCategory: 'personal_browser',
          frontmost: false,
        },
        {
          name: '1Password',
          bundleId: 'com.agilebits.onepassword7',
          blocked: true,
          blockCategory: 'password_manager',
          frontmost: false,
        },
        {
          name: 'OpenSuperBot',
          bundleId: 'io.github.wolfqing.opensuperbot',
          blocked: true,
          blockCategory: 'self_app',
          frontmost: false,
        },
      ] as DesktopAxRunningApp[]),
  }

  const calls: Array<{ method: string; args: unknown[] }> = []

  const driver: DesktopAxDriver = {
    get platform() {
      return state.platform
    },
    async probe() {
      calls.push({ method: 'probe', args: [] })
      return {
        platform: state.platform,
        available: state.available,
        writeSupported: state.writeSupported,
        whyCode: state.whyCode,
      }
    },
    async frontmostApp() {
      calls.push({ method: 'frontmostApp', args: [] })
      return state.frontmost
    },
    async listApps() {
      calls.push({ method: 'listApps', args: [] })
      return state.runningApps
    },
    async inspectApp(appName, inspectOpts) {
      calls.push({ method: 'inspectApp', args: [appName, inspectOpts] })
      return {
        ok: true,
        appName,
        windowTitle: 'Meeting Notes',
        nodes: [
          { path: [0], role: 'AXTextArea', title: 'Note Body', value: 'Agenda draft', enabled: true },
          { path: [1], role: 'AXButton', title: 'Delete Note', enabled: true },
          { path: [2], role: 'AXSecureTextField', title: 'Master PIN', isPassword: true, value: '', enabled: true },
          { path: [3], role: 'AXButton', title: 'Bold', enabled: true },
        ],
        truncated: false,
      }
    },
    async focusApp(appName) {
      calls.push({ method: 'focusApp', args: [appName] })
      state.frontmost = { name: appName, bundleId: null }
      return { ok: true, summary: `Focused ${appName}` }
    },
    async click(appName, target) {
      calls.push({ method: 'click', args: [appName, target] })
      return { ok: true, summary: `Clicked ${target.title ?? JSON.stringify(target.path)} in ${appName}` }
    },
    async type(appName, target) {
      calls.push({ method: 'type', args: [appName, target] })
      return { ok: true, summary: `Typed in ${appName}` }
    },
    async press(appName, input) {
      calls.push({ method: 'press', args: [appName, input] })
      return { ok: true, summary: `Pressed ${[...(input.modifiers ?? []), input.key].join('+')} in ${appName}` }
    },
  }

  return { driver, state, calls }
}

// ---------------------------------------------------------------------------
// 1. Hard Blocklist Tests
// ---------------------------------------------------------------------------

describe('checkBlockedDesktopApp — hard blocklist across all 4 categories', () => {
  it('blocks self_app (OpenSuperBot & Electron) by name and bundleId to prevent self-approval bypass', () => {
    const cases: Array<[string, string?]> = [
      ['OpenSuperBot'],
      ['OpenSuperBot.app'],
      ['  opensuperbot  '],
      ['OpenSuperBot Helper'],
      ['Electron'],
      ['Electron.exe'],
      ['CustomWrapper', 'io.github.wolfqing.opensuperbot'],
      ['CustomWrapper', 'io.github.wolfqing.opensuperbot.dev'],
      ['CustomWrapper', 'com.github.electron'],
    ]
    for (const [name, bundleId] of cases) {
      expect(checkBlockedDesktopApp(name, bundleId), `expected self_app block for ${name}/${bundleId}`).toEqual({
        blocked: true,
        category: 'self_app',
      })
    }
  })

  it('blocks personal browsers by display name, executable suffix, path prefix, and bundle ID', () => {
    const byName = [
      'Chrome',
      'Google Chrome.app',
      'Google Chrome Canary',
      'Google Chrome Beta',
      'Chromium',
      'Safari',
      'Safari Technology Preview',
      'Firefox',
      'Firefox Developer Edition',
      'Firefox Nightly',
      'Arc',
      'Microsoft Edge',
      'msedge.exe',
      'Brave',
      'Brave Browser',
      'Opera',
      'Opera GX',
      'Vivaldi',
      'Orion',
      'Zen',
      'Zen Browser',
      'Tor Browser',
      'DuckDuckGo',
      'Waterfox',
      'LibreWolf',
      'Floorp',
      'Helium',
      '/Applications/Google Chrome.app',
    ]
    for (const name of byName) {
      expect(checkBlockedDesktopApp(name), `expected personal_browser block for ${name}`).toEqual({
        blocked: true,
        category: 'personal_browser',
      })
    }

    const byBundle = [
      'com.google.Chrome',
      'com.google.Chrome.canary',
      'org.chromium.Chromium',
      'com.apple.Safari',
      'org.mozilla.firefox',
      'company.thebrowser.Browser',
      'com.microsoft.edgemac',
      'com.brave.browser',
      'com.operasoftware.Opera',
      'com.vivaldi.Vivaldi',
      'com.kagi.kagimacos',
      'app.zen-browser.zen',
      'org.torproject.torbrowser',
      'com.duckduckgo.macos.browser',
    ]
    for (const bundleId of byBundle) {
      expect(checkBlockedDesktopApp('InnocentName', bundleId), `expected bundle block for ${bundleId}`).toEqual({
        blocked: true,
        category: 'personal_browser',
      })
    }
  })

  it('blocks password managers and Keychain by name and bundle ID', () => {
    const byName = [
      '1Password',
      '1Password 7',
      '1Password 8.app',
      'Bitwarden',
      'KeePassXC',
      'KeePass',
      'Dashlane',
      'LastPass',
      'Enpass',
      'NordPass',
      'Proton Pass',
      'ProtonPass',
      'RoboForm',
      'Keychain Access',
      'Passwords',
    ]
    for (const name of byName) {
      expect(checkBlockedDesktopApp(name), `expected password_manager block for ${name}`).toEqual({
        blocked: true,
        category: 'password_manager',
      })
    }

    const byBundle = [
      'com.agilebits.onepassword7',
      'com.bitwarden.desktop',
      'org.keepassxc.keepassxc',
      'com.dashlane.Dashlane',
      'com.lastpass.LastPass',
      'com.apple.keychainaccess',
      'com.apple.Passwords',
    ]
    for (const bundleId of byBundle) {
      expect(checkBlockedDesktopApp('VaultApp', bundleId), `expected password bundle block for ${bundleId}`).toEqual({
        blocked: true,
        category: 'password_manager',
      })
    }
  })

  it('blocks terminals and system utilities by name and bundle ID', () => {
    const byName = [
      'Terminal',
      'iTerm',
      'iTerm2',
      'Warp',
      'Alacritty',
      'kitty',
      'WezTerm',
      'Ghostty',
      'Hyper',
      'Tabby',
      'Windows Terminal',
      'WindowsTerminal.exe',
      'PowerShell',
      'pwsh.exe',
      'Command Prompt',
      'cmd.exe',
      'conhost.exe',
      'System Settings',
      'System Preferences',
      'Activity Monitor',
      'Disk Utility',
      'Console',
      'Script Editor',
      'Automator',
      'Shortcuts',
      'Task Manager',
      'taskmgr.exe',
      'Registry Editor',
      'regedit.exe',
      'mmc.exe',
      'Control Panel',
      'C:\\Windows\\System32\\cmd.exe',
    ]
    for (const name of byName) {
      expect(checkBlockedDesktopApp(name), `expected terminal_or_system block for ${name}`).toEqual({
        blocked: true,
        category: 'terminal_or_system',
      })
    }

    const byBundle = [
      'com.apple.Terminal',
      'com.googlecode.iterm2',
      'dev.warp.Warp-Stable',
      'org.alacritty',
      'net.kovidgoyal.kitty',
      'com.github.wez.wezterm',
      'com.mitchellh.ghostty',
      'com.apple.systempreferences',
      'com.apple.SystemSettings',
      'com.apple.ActivityMonitor',
      'com.apple.DiskUtility',
      'com.apple.Console',
      'com.apple.ScriptEditor2',
      'com.apple.Automator',
      'com.apple.shortcuts',
    ]
    for (const bundleId of byBundle) {
      expect(checkBlockedDesktopApp('UtilApp', bundleId), `expected system bundle block for ${bundleId}`).toEqual({
        blocked: true,
        category: 'terminal_or_system',
      })
    }
  })

  it('rejects empty or overlong names fail-closed while allowing regular productivity apps', () => {
    expect(checkBlockedDesktopApp('').blocked).toBe(true)
    expect(checkBlockedDesktopApp('   \u0007\n ').blocked).toBe(true)
    expect(checkBlockedDesktopApp('A'.repeat(121)).blocked).toBe(true)

    for (const safe of ['Notes', 'Notes.app', 'Finder', 'Numbers', 'Pages', 'TextEdit', 'Preview', 'Excel.exe']) {
      expect(checkBlockedDesktopApp(safe)).toEqual({ blocked: false })
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Allowlist Normalization Tests
// ---------------------------------------------------------------------------

describe('normalizeAllowedDesktopApps & isAppInAllowlist', () => {
  it('trims, strips control chars, deduplicates case-insensitively, and enforces 20-app / 80-char limits', () => {
    const res = normalizeAllowedDesktopApps(['  Notes  ', 'notes', 'Notes.app', 'Finder\u0000', 'Text\t\tEdit'])
    expect(res).toEqual({ ok: true, apps: ['Notes', 'Finder', 'Text Edit'] })

    const twenty = Array.from({ length: 20 }, (_, i) => `App ${i + 1}`)
    expect(normalizeAllowedDesktopApps(twenty).ok).toBe(true)

    const twentyOne = Array.from({ length: 21 }, (_, i) => `App ${i + 1}`)
    expect(normalizeAllowedDesktopApps(twentyOne)).toMatchObject({ ok: false, code: 'invalid_desktop_ax' })

    expect(normalizeAllowedDesktopApps(['X'.repeat(81)])).toMatchObject({ ok: false, code: 'invalid_desktop_ax' })
    expect(normalizeAllowedDesktopApps(['/Applications/Notes.app'])).toMatchObject({
      ok: false,
      code: 'invalid_desktop_ax',
    })
  })

  it('rejects any blocked app inside allowlist with desktop_ax_app_blocked + category', () => {
    expect(normalizeAllowedDesktopApps(['Notes', 'Google Chrome'])).toMatchObject({
      ok: false,
      code: 'desktop_ax_app_blocked',
      blockedApp: 'Google Chrome',
      category: 'personal_browser',
    })
    expect(normalizeAllowedDesktopApps(['OpenSuperBot'])).toMatchObject({
      ok: false,
      code: 'desktop_ax_app_blocked',
      blockedApp: 'OpenSuperBot',
      category: 'self_app',
    })
    expect(normalizeAllowedDesktopApps(['1Password 8'])).toMatchObject({
      ok: false,
      code: 'desktop_ax_app_blocked',
      blockedApp: '1Password 8',
      category: 'password_manager',
    })
    expect(normalizeAllowedDesktopApps(['iTerm2'])).toMatchObject({
      ok: false,
      code: 'desktop_ax_app_blocked',
      blockedApp: 'iTerm2',
      category: 'terminal_or_system',
    })
  })

  it('isAppInAllowlist matches normalized names and fails closed for blocked apps even if present', () => {
    expect(isAppInAllowlist('Notes.app', ['Notes'])).toBe(true)
    expect(isAppInAllowlist('notes', ['Notes'])).toBe(true)
    expect(isAppInAllowlist('Pages', ['Notes'])).toBe(false)
    expect(isAppInAllowlist('Google Chrome', ['Google Chrome'])).toBe(false)
    expect(isAppInAllowlist('Notes', ['Notes'], 'com.google.Chrome')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 3. Guardrail Classifier Tests
// ---------------------------------------------------------------------------

describe('evaluateDesktopAxGuardrail & formatting', () => {
  it('allows safe zero-modifier navigation keys and guards shortcuts, Return, and Delete', () => {
    for (const key of ['Tab', 'Escape', 'esc', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']) {
      expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key }), `safe nav key ${key}`).toEqual({
        blocked: false,
      })
    }

    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 's', modifiers: ['cmd'] })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_shortcut',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'cmd+q' })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'w', modifiers: ['cmd'] })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'f4', modifiers: ['alt'] })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'Return' })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_submit_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'Enter' })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_submit_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'Delete' })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })
    expect(evaluateDesktopAxGuardrail('desktop_press', 'Notes', { key: 'Backspace' })).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })

    expect(parseDesktopPressInput('cmd+invalid_key_xyz').ok).toBe(false)
    expect(parseDesktopPressInput('a', ['hyper']).ok).toBe(false)
  })

  it('classifies bilingual EN+ZH high-risk click buttons and permits benign UI clicks', () => {
    for (const safe of ['Bold', 'Italic', 'Zoom In', 'New Folder', '新建备忘录', '折叠侧栏']) {
      expect(evaluateDesktopAxGuardrail('desktop_click', 'Notes', { title: safe }), `safe click ${safe}`).toEqual({
        blocked: false,
      })
    }

    for (const purchase of ['Pay Now', 'Checkout', 'Subscribe', '立即支付', '确认付款', '去结账', '购买', '转账']) {
      expect(evaluateDesktopAxGuardrail('desktop_click', 'App', { title: purchase }), `purchase ${purchase}`).toMatchObject({
        blocked: true,
        riskCode: 'desktop_purchase_action',
        approvalKind: 'purchase',
      })
    }

    for (const destructive of ['Delete', 'Empty Trash', 'Quit App', 'Uninstall', '删除', '移除', '清空', '销毁', '注销', '退出', '卸载']) {
      expect(evaluateDesktopAxGuardrail('desktop_click', 'App', { title: destructive }), `destructive ${destructive}`).toMatchObject({
        blocked: true,
        riskCode: 'desktop_destructive_action',
        approvalKind: 'other',
      })
    }

    for (const submit of ['Send', 'Submit', 'Publish', 'Approve', 'Grant Access', '发送', '提交', '发布', '群发', '授权', '同意']) {
      expect(evaluateDesktopAxGuardrail('desktop_click', 'App', { title: submit }), `submit ${submit}`).toMatchObject({
        blocked: true,
        riskCode: 'desktop_submit_action',
        approvalKind: 'other',
      })
    }

    // Path-only click still caught when resolvedLabel carries a high-risk label
    expect(
      evaluateDesktopAxGuardrail('desktop_click', 'Notes', { path: [1] }, { resolvedLabel: 'Delete Note' }),
    ).toMatchObject({
      blocked: true,
      riskCode: 'desktop_destructive_action',
    })
  })

  it('allows plain desktop_type and guards submit:true or sensitive target labels, redacting secrets in approval text', () => {
    expect(evaluateDesktopAxGuardrail('desktop_type', 'Notes', { title: 'Note Body', text: 'Hello' })).toEqual({
      blocked: false,
    })

    expect(
      evaluateDesktopAxGuardrail('desktop_type', 'Notes', { title: 'Search', text: 'Q3 plan', submit: true }),
    ).toMatchObject({
      blocked: true,
      riskCode: 'desktop_submit_action',
    })

    expect(
      evaluateDesktopAxGuardrail('desktop_type', 'Billing', { title: '确认付款金额', text: '99.00', submit: false }),
    ).toMatchObject({
      blocked: true,
      riskCode: 'desktop_purchase_action',
      approvalKind: 'purchase',
    })

    const frozen: FrozenDesktopAxGuardrailExecution = {
      kind: 'desktop_ax_guardrail',
      tool: 'desktop_type',
      appName: 'Notes',
      args: { title: 'Send Message', text: 'Authorization: Bearer example_session_value_12345', submit: true },
      riskCode: 'desktop_submit_action',
    }
    expect(isFrozenDesktopAxGuardrailExecution(frozen)).toBe(true)
    expect(isFrozenDesktopAxGuardrailExecution({ kind: 'computer_guardrail' })).toBe(false)

    const formatted = formatDesktopAxApprovalText(frozen)
    expect(formatted.target).toBe('desktop:notes')
    expect(formatted.detail).toContain('<hidden>')
    expect(formatted.detail).not.toContain('example_session_value_12345')
  })
})

// ---------------------------------------------------------------------------
// 4. Focus Yield & Global Single-Owner Lease Tests
// ---------------------------------------------------------------------------

describe('createDesktopFocusManager — focus yield & single-owner lease', () => {
  it('yields immediately on write when operator switches away without leaking sensitive frontmost app name', async () => {
    let clock = 1_000_000
    const statusEvents: unknown[] = []
    const mgr = createDesktopFocusManager({
      now: () => clock,
      onStatusChange: (ev) => statusEvents.push(ev),
    })
    const { driver, state } = createMockDriver({
      frontmost: { name: 'Notes', bundleId: 'com.apple.Notes' },
    })

    // Matching frontmost acquires active lease
    expect(await mgr.verifyOrYieldForWrite('alice', 'Notes', driver)).toEqual({ ok: true })
    expect(mgr.statusOf('alice')).toEqual({ focusState: 'active', activeApp: 'Notes', lastYieldedAt: null })

    // Operator switches to 1Password — must yield immediately and NEVER expose "1Password"
    state.frontmost = { name: '1Password', bundleId: 'com.agilebits.onepassword7' }
    clock += 1_500
    const res = await mgr.verifyOrYieldForWrite('alice', 'Notes', driver)
    expect(res).toEqual({ ok: false, yielded: true, reason: 'operator_focus_yield' })
    expect(JSON.stringify(res)).not.toContain('1Password')
    expect(JSON.stringify(statusEvents)).not.toContain('1Password')
    expect(mgr.statusOf('alice')).toEqual({ focusState: 'yielded', activeApp: null, lastYieldedAt: clock })
  })

  it('allows focus_app from OpenSuperBot / idle desktop / same app, and yields from external apps', async () => {
    const mgr = createDesktopFocusManager()
    const { driver, state } = createMockDriver()

    // From OpenSuperBot -> allowed
    state.frontmost = { name: 'OpenSuperBot', bundleId: 'io.github.wolfqing.opensuperbot' }
    expect(await mgr.verifyOrYieldForFocus('alice', 'Notes', driver)).toEqual({ ok: true })

    // From idle desktop (null) -> allowed
    state.frontmost = null
    expect(await mgr.verifyOrYieldForFocus('alice', 'Notes', driver)).toEqual({ ok: true })

    // From external app (VS Code / Google Chrome) -> yields immediately without stealing focus
    state.frontmost = { name: 'Google Chrome', bundleId: 'com.google.Chrome' }
    const yielded = await mgr.verifyOrYieldForFocus('alice', 'Notes', driver)
    expect(yielded).toEqual({ ok: false, yielded: true, reason: 'operator_focus_yield' })
    expect(JSON.stringify(yielded)).not.toContain('Chrome')
  })

  it('enforces global single-owner lease across teammates with 30s TTL and immediate release', async () => {
    let clock = 5_000_000
    const mgr = createDesktopFocusManager({ leaseTtlMs: 30_000, now: () => clock })
    const { driver } = createMockDriver({ frontmost: { name: 'Notes', bundleId: 'com.apple.Notes' } })

    expect(await mgr.verifyOrYieldForWrite('alice', 'Notes', driver)).toEqual({ ok: true })
    expect(await mgr.verifyOrYieldForWrite('bob', 'Notes', driver)).toEqual({
      ok: false,
      yielded: true,
      reason: 'another_bot_active',
    })

    // Removing app from allowlist releases lease immediately
    mgr.releaseIfAppRemoved('alice', ['Finder'])
    expect(mgr.statusOf('alice').focusState).toBe('idle')
    expect(await mgr.verifyOrYieldForWrite('bob', 'Notes', driver)).toEqual({ ok: true })

    // After 30s TTL expires, another teammate can acquire
    clock += 31_000
    expect(await mgr.verifyOrYieldForWrite('alice', 'Notes', driver)).toEqual({ ok: true })
  })
})

// ---------------------------------------------------------------------------
// 5. Cross-Platform Driver Security & Behavior Tests
// ---------------------------------------------------------------------------

describe('createDesktopAxDriver — zero-interpolation & cross-platform behavior', () => {
  it('macOS: sends all parameters strictly via stdin JSON with static JXA script, caches probe 15s, hides AXSecureTextField values', async () => {
    let clock = 10_000
    const execCalls: ExecWithStdinInput[] = []
    const driver = createDesktopAxDriver({
      platform: 'darwin',
      now: () => clock,
      execWithStdin: async (input) => {
        execCalls.push(input)
        const payload = JSON.parse(input.stdin) as { cmd: string }
        if (payload.cmd === 'probe') {
          return { stdout: JSON.stringify({ ok: true, enabled: true }), stderr: '', exitCode: 0 }
        }
        if (payload.cmd === 'inspect_app') {
          return {
            stdout: JSON.stringify({
              ok: true,
              windowTitle: 'Login Window',
              nodes: [
                { path: [0], role: 'AXTextField', title: 'Username', value: 'alice', enabled: true },
                // Even if an upstream script tried to return a value on AXSecureTextField, driver sanitizes it out
                { path: [1], role: 'AXSecureTextField', title: 'Password', value: 'should-never-appear', enabled: true },
              ],
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        return { stdout: JSON.stringify({ ok: true, summary: 'done' }), stderr: '', exitCode: 0 }
      },
    })

    const p1 = await driver.probe()
    expect(p1).toEqual({ platform: 'darwin', available: true, writeSupported: true, whyCode: null })
    expect(execCalls).toHaveLength(1)

    // Cached within 15s
    clock += 5_000
    await driver.probe()
    expect(execCalls).toHaveLength(1)

    // Forced refresh re-probes
    await driver.probe({ refresh: true })
    expect(execCalls).toHaveLength(2)

    // Injection payload in appName and text must NEVER appear in args or static JXA script
    const hostileApp = 'Notes"); evil(); //'
    const hostileText = 'hello $(touch /tmp/pwned)'
    await driver.type(hostileApp, { title: 'Body', text: hostileText })

    const typeCall = execCalls[execCalls.length - 1]!
    expect(typeCall.file).toBe('/usr/bin/osascript')
    expect(typeCall.args).toEqual(['-l', 'JavaScript', '-e', MACOS_JXA_SCRIPT])
    expect(typeCall.args.join(' ')).not.toContain(hostileApp)
    expect(typeCall.args.join(' ')).not.toContain(hostileText)
    expect(JSON.parse(typeCall.stdin)).toMatchObject({ cmd: 'type', appName: hostileApp, text: hostileText })
    expect(Object.keys(typeCall.env)).toEqual(['PATH', 'LANG', 'LC_ALL'])

    // Password field value is ALWAYS blanked + isPassword: true
    const inspected = await driver.inspectApp('Notes')
    expect(inspected.ok).toBe(true)
    const pwdNode = inspected.nodes?.find((n) => n.role === 'AXSecureTextField')
    expect(pwdNode).toMatchObject({ role: 'AXSecureTextField', isPassword: true, value: '' })
    expect(JSON.stringify(inspected)).not.toContain('should-never-appear')
  })

  it('Windows: probes read-only and refuses all writes with desktop_ax_write_unsupported without spawning PowerShell', async () => {
    const execCalls: ExecWithStdinInput[] = []
    const driver = createDesktopAxDriver({
      platform: 'win32',
      execWithStdin: async (input) => {
        execCalls.push(input)
        const payload = JSON.parse(input.stdin) as { cmd: string }
        if (payload.cmd === 'probe') {
          return { stdout: JSON.stringify({ ok: true, available: true, writeSupported: false }), stderr: '', exitCode: 0 }
        }
        return { stdout: JSON.stringify({ ok: true, windowTitle: 'Notepad', nodes: [] }), stderr: '', exitCode: 0 }
      },
    })

    expect(await driver.probe()).toEqual({
      platform: 'win32',
      available: true,
      writeSupported: false,
      whyCode: 'windows_read_only',
    })
    expect(execCalls[0]!.file).toBe('powershell.exe')
    expect(execCalls[0]!.args).toEqual(['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PS_SCRIPT])

    const beforeWrites = execCalls.length
    expect(await driver.focusApp('Notepad')).toMatchObject({ ok: false, code: 'desktop_ax_write_unsupported' })
    expect(await driver.click('Notepad', { title: 'File' })).toMatchObject({ ok: false, code: 'desktop_ax_write_unsupported' })
    expect(await driver.type('Notepad', { title: 'Editor', text: 'hi' })).toMatchObject({
      ok: false,
      code: 'desktop_ax_write_unsupported',
    })
    expect(await driver.press('Notepad', { key: 'Tab' })).toMatchObject({ ok: false, code: 'desktop_ax_write_unsupported' })
    expect(execCalls.length).toBe(beforeWrites)
  })

  it('Linux: degrades honestly to platform_unsupported without executing subprocesses', async () => {
    const execSpy = vi.fn()
    const driver = createDesktopAxDriver({ platform: 'linux', execWithStdin: execSpy })
    expect(await driver.probe()).toEqual({
      platform: 'linux',
      available: false,
      writeSupported: false,
      whyCode: 'platform_unsupported',
    })
    expect(await driver.listApps()).toEqual([])
    expect(await driver.frontmostApp()).toBeNull()
    expect(await driver.inspectApp('Notes')).toMatchObject({ ok: false, code: 'platform_unsupported' })
    expect(execSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 6. Full HTTP + Agent + Frozen Approval End-to-End Integration Tests
// ---------------------------------------------------------------------------

describe('HTTP API + Agent tools + Frozen Approval 4-point re-checks', () => {
  it('enforces container_mode restriction in Docker mode and supports full config/apps APIs in local mode', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'alice', name: 'Alice', role: 'Assistant', emoji: '🤖', soul_path: '' })
    const llm = scriptedLlm([])
    const { driver, state } = createMockDriver()

    // 1. Docker mode always reports container_mode and rejects PATCH / apps with 409 desktop_ax_local_only
    const dockerApp = createApp({
      db,
      llm,
      computers: { kind: 'docker' },
      desktopAxDriver: driver,
    })
    const dockerComp = await (await dockerApp.app.request('/api/bots/alice/computer')).json()
    expect(dockerComp.desktopAx).toMatchObject({
      enabled: false,
      available: false,
      writeSupported: false,
      whyCode: 'container_mode',
      allowedApps: [],
    })
    const dockerPatch = await dockerApp.app.request(
      '/api/bots/alice/computer/desktop-ax',
      jsonReq({ enabled: true, allowedApps: ['Notes'] }, 'PATCH'),
    )
    expect(dockerPatch.status).toBe(409)
    expect(await dockerPatch.json()).toMatchObject({ code: 'desktop_ax_local_only' })

    const dockerApps = await dockerApp.app.request('/api/bots/alice/computer/desktop-ax/apps')
    expect(dockerApps.status).toBe(409)
    expect(await dockerApps.json()).toMatchObject({ code: 'desktop_ax_local_only' })

    // 2. Local mode
    const events: GatewayEvent[] = []
    const localApp = createApp({
      db,
      llm,
      pool: makeFakePool(),
      computers: { kind: 'local' },
      desktopAxDriver: driver,
    })
    localApp.hub.add({ send: (d) => events.push(JSON.parse(d) as GatewayEvent) })

    // Permission missing -> 409 mac_accessibility_permission_required
    state.available = false
    state.writeSupported = false
    state.whyCode = 'mac_accessibility_permission_required'
    const noPerm = await localApp.app.request(
      '/api/bots/alice/computer/desktop-ax',
      jsonReq({ enabled: true }, 'PATCH'),
    )
    expect(noPerm.status).toBe(409)
    expect(await noPerm.json()).toMatchObject({ code: 'mac_accessibility_permission_required' })

    // Permission granted -> reject blocked app with 400 desktop_ax_app_blocked
    state.available = true
    state.writeSupported = true
    state.whyCode = null
    const blockedRes = await localApp.app.request(
      '/api/bots/alice/computer/desktop-ax',
      jsonReq({ enabled: true, allowedApps: ['Notes', 'Google Chrome'] }, 'PATCH'),
    )
    expect(blockedRes.status).toBe(400)
    expect(await blockedRes.json()).toMatchObject({
      code: 'desktop_ax_app_blocked',
      params: { app: 'Google Chrome', category: 'personal_browser' },
    })

    // Valid enable + allowlist succeeds
    const okPatch = await localApp.app.request(
      '/api/bots/alice/computer/desktop-ax',
      jsonReq({ enabled: true, allowedApps: ['Notes', 'notes', 'Finder'] }, 'PATCH'),
    )
    expect(okPatch.status).toBe(200)
    expect(await okPatch.json()).toMatchObject({
      ok: true,
      desktopAx: {
        enabled: true,
        available: true,
        writeSupported: true,
        platform: 'darwin',
        whyCode: null,
        allowedApps: ['Notes', 'Finder'],
        focusState: 'idle',
      },
    })
    expect(getBotDesktopAx(db, 'alice')).toEqual({ enabled: true, allowedApps: ['Notes', 'Finder'] })

    // GET /api/bots/:id/computer includes desktopAx
    const localComp = await (await localApp.app.request('/api/bots/alice/computer')).json()
    expect(localComp.desktopAx).toMatchObject({
      enabled: true,
      available: true,
      allowedApps: ['Notes', 'Finder'],
    })

    // GET /api/bots/:id/computer/desktop-ax/apps lists running apps with blocked categories
    const appsRes = await localApp.app.request('/api/bots/alice/computer/desktop-ax/apps')
    expect(appsRes.status).toBe(200)
    const appsBody = (await appsRes.json()) as { apps: DesktopAxRunningApp[] }
    expect(appsBody.apps.some((a) => a.name === 'Notes' && !a.blocked)).toBe(true)
    expect(appsBody.apps.some((a) => a.name === 'OpenSuperBot' && a.blocked && a.blockCategory === 'self_app')).toBe(true)

    await localApp.stopAll()
    await dockerApp.stopAll()
    db.close()
  })

  it('conditionally exposes desktop_* tools (none when off, read-only on Windows, full on macOS), taints inspect reads, and blocks password fields', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'alice', name: 'Alice', role: 'Assistant', emoji: '🤖', soul_path: '' })
    const bot = db.prepare('SELECT * FROM bots WHERE id = ?').get('alice') as {
      id: string; name: string; role: string; emoji: string; soul_path: string
    }
    const threadId = ensureDmThread(db, 'alice')
    const events = { onMessage: () => {}, onStatus: () => {} }

    // 1. Disabled -> 0 desktop_* tools exposed
    const llmOff = scriptedLlm([{ content: 'No desktop tools.' }])
    await runTurn({ db, llm: llmOff, bot, soul: '', threadId, origin: 'operator' }, 'hi', events)
    expect(llmOff.seenTools[0]!.some((t) => t.function.name.startsWith('desktop_'))).toBe(false)

    // 2. Windows read-only -> ONLY desktop_list_apps and desktop_inspect_app exposed
    const winMock = createMockDriver({ platform: 'win32', available: true, writeSupported: false, whyCode: 'windows_read_only' })
    const llmWin = scriptedLlm([{ content: 'Read only.' }])
    await runTurn(
      {
        db,
        llm: llmWin,
        bot,
        soul: '',
        threadId,
        origin: 'operator',
        desktopAx: {
          enabled: true,
          available: true,
          writeSupported: false,
          allowedApps: ['Notepad'],
          driver: winMock.driver,
          focusManager: createDesktopFocusManager(),
        },
      },
      'inspect notepad',
      events,
    )
    const winDesktopTools = llmWin.seenTools[0]!.map((t) => t.function.name).filter((n) => n.startsWith('desktop_'))
    expect(winDesktopTools.sort()).toEqual(['desktop_inspect_app', 'desktop_list_apps'])
    expect(llmWin.seenMessages[0]![0]!.content).toContain('read-only desktop accessibility mode')

    // 3. macOS full -> desktop_list_apps filters out blocked apps; desktop_inspect_app taints turn; password field refused
    const macMock = createMockDriver({ frontmost: { name: 'Notes', bundleId: 'com.apple.Notes' } })
    let taintedCalled = false
    const llmMac = scriptedLlm([
      { toolCalls: [{ id: 't1', name: 'desktop_list_apps', args: {} }] },
      { toolCalls: [{ id: 't2', name: 'desktop_inspect_app', args: { app: 'Notes' } }] },
      { toolCalls: [{ id: 't3', name: 'desktop_type', args: { app: 'Notes', path: [2], text: '1234' } }] },
      { content: 'Finished check.' },
    ])
    await runTurn(
      {
        db,
        llm: llmMac,
        bot,
        soul: '',
        threadId,
        origin: 'operator',
        onTainted: () => {
          taintedCalled = true
        },
        desktopAx: {
          enabled: true,
          available: true,
          writeSupported: true,
          allowedApps: ['Notes'],
          driver: macMock.driver,
          focusManager: createDesktopFocusManager(),
        },
      },
      'check notes',
      events,
    )
    const macDesktopTools = llmMac.seenTools[0]!.map((t) => t.function.name).filter((n) => n.startsWith('desktop_'))
    expect(macDesktopTools.sort()).toEqual([
      'desktop_click',
      'desktop_focus_app',
      'desktop_inspect_app',
      'desktop_list_apps',
      'desktop_press',
      'desktop_type',
    ])
    expect(taintedCalled).toBe(true)

    const toolReplies = llmMac.seenMessages[llmMac.seenMessages.length - 1]!.filter((m) => m.role === 'tool')
    // Blocked apps (Chrome, 1Password, OpenSuperBot) are filtered out of desktop_list_apps
    expect(toolReplies[0]!.content).toContain('Notes')
    expect(toolReplies[0]!.content).not.toContain('Google Chrome')
    expect(toolReplies[0]!.content).not.toContain('1Password')
    expect(toolReplies[0]!.content).not.toContain('OpenSuperBot')
    // Attempting to type into cached password node path [2] is refused before calling driver.type
    expect(toolReplies[2]!.content).toContain('password fields cannot be clicked or typed into')
    expect(macMock.calls.some((c) => c.method === 'type')).toBe(false)

    db.close()
  })

  it('holds high-risk desktop action in frozen approval (non-editable, non-rememberable) and enforces all 4 real-time re-checks on approve', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'alice', name: 'Alice', role: 'Assistant', emoji: '🤖', soul_path: '' })
    ensureDmThread(db, 'alice')
    setBotDesktopAx(db, 'alice', { enabled: true, allowedApps: ['Notes'] })

    const { driver, state, calls } = createMockDriver({
      frontmost: { name: 'Notes', bundleId: 'com.apple.Notes' },
    })

    // Script 3 high-risk tool turns (1 for disable check, 1 for focus switch check, 1 for successful execution)
    const llm = scriptedLlm([
      // Turn 1: inspect then path-only click on [1] ("Delete Note") -> held by guardrail!
      { toolCalls: [{ id: 'c1', name: 'desktop_inspect_app', args: { app: 'Notes' } }] },
      { toolCalls: [{ id: 'c2', name: 'desktop_click', args: { app: 'Notes', path: [1] } }] },
      { content: 'Waiting for approval #1.' },
      // Turn 2: desktop_press cmd+s -> held by guardrail!
      { toolCalls: [{ id: 'c3', name: 'desktop_press', args: { app: 'Notes', key: 's', modifiers: ['cmd'] } }] },
      { content: 'Waiting for approval #2.' },
      // Turn 3: desktop_press Return -> held by guardrail!
      { toolCalls: [{ id: 'c4', name: 'desktop_press', args: { app: 'Notes', key: 'Return' } }] },
      { content: 'Waiting for approval #3.' },
      // Turn 4 (resume after approval #3 succeeds):
      { content: 'Confirmed Return was pressed.' },
    ])

    const gw = createApp({
      db,
      llm,
      pool: makeFakePool(),
      computers: { kind: 'local' },
      desktopAxDriver: driver,
    })

    const waitIdle = async () => {
      for (let i = 0; i < 60; i++) {
        if (!gw.isBusy('alice')) return
        await new Promise((r) => setTimeout(r, 15))
      }
    }

    // --- Trigger Approval #1 (path-only click on cached "Delete Note") ---
    await gw.app.request('/api/threads/dm:alice/messages', jsonReq({ text: 'Delete old note' }))
    await waitIdle()

    const msgs1 = listMessages(db, 'dm:alice')
    const chip1 = msgs1.find((m) => m.kind === 'approval_request')
    expect(chip1).toBeTruthy()
    const payload1 = chip1!.payload as Record<string, unknown>
    const approvalId1 = Number(payload1.approvalId)
    expect(payload1.canRemember).toBe(false)
    expect(payload1.editable).toBeUndefined()
    expect(String(payload1.action)).toContain('Delete Note')

    // Editing desktop_ax_guardrail approval is strictly rejected
    const row1 = getApproval(db, approvalId1)!
    expect(applyApprovalEdit(row1, { kind: 'mcp', args: { app: 'Notes', title: 'Bold' } })).toEqual({
      ok: false,
      error: 'Desktop accessibility guardrail approvals cannot be edited.',
    })

    // Remembering desktop_ax_guardrail approval is strictly rejected (400)
    const remRes = await gw.app.request(
      `/api/approvals/${approvalId1}`,
      jsonReq({ decision: 'approve', remember: '24h' }),
    )
    expect(remRes.status).toBe(400)

    // Re-check 1: Disable desktop_ax before approving #1 -> fails safely, driver.click NOT called!
    await gw.app.request('/api/bots/alice/computer/desktop-ax', jsonReq({ enabled: false }, 'PATCH'))
    const approve1 = await gw.app.request(`/api/approvals/${approvalId1}`, jsonReq({ decision: 'approve' }))
    expect(approve1.status).toBe(202)
    await waitIdle()
    expect(getApproval(db, approvalId1)?.execution_status).toBe('failed')
    expect(getApproval(db, approvalId1)?.execution_detail).toContain('disabled')
    expect(calls.some((c) => c.method === 'click')).toBe(false)

    // Re-enable for Approval #2
    await gw.app.request('/api/bots/alice/computer/desktop-ax', jsonReq({ enabled: true, allowedApps: ['Notes'] }, 'PATCH'))
    await gw.app.request('/api/threads/dm:alice/messages', jsonReq({ text: 'Save the note with cmd+s' }))
    await waitIdle()

    const approvalId2 = Number(
      (listMessages(db, 'dm:alice').filter((m) => m.kind === 'approval_request').at(-1)!.payload as { approvalId: number })
        .approvalId,
    )

    // Re-check 4: Operator switches focus to Google Chrome during approval -> yields safely, driver.press NOT called, Chrome NOT leaked!
    state.frontmost = { name: 'Google Chrome', bundleId: 'com.google.Chrome' }
    const approve2 = await gw.app.request(`/api/approvals/${approvalId2}`, jsonReq({ decision: 'approve' }))
    expect(approve2.status).toBe(202)
    await waitIdle()
    const after2 = getApproval(db, approvalId2)!
    expect(after2.execution_status).toBe('failed')
    expect(after2.execution_detail).toContain('operator_focus_yield')
    expect(after2.execution_detail).not.toContain('Chrome')
    expect(calls.some((c) => c.method === 'press')).toBe(false)

    // --- Trigger Approval #3 while frontmost IS Notes -> executes ONCE and succeeds! ---
    state.frontmost = { name: 'Notes', bundleId: 'com.apple.Notes' }
    await gw.app.request('/api/threads/dm:alice/messages', jsonReq({ text: 'Press Return in Notes' }))
    await waitIdle()

    const approvalId3 = Number(
      (listMessages(db, 'dm:alice').filter((m) => m.kind === 'approval_request').at(-1)!.payload as { approvalId: number })
        .approvalId,
    )
    const approve3 = await gw.app.request(`/api/approvals/${approvalId3}`, jsonReq({ decision: 'approve' }))
    expect(approve3.status).toBe(202)
    await waitIdle()

    const after3 = getApproval(db, approvalId3)!
    expect(after3.execution_status).toBe('succeeded')
    expect(calls.filter((c) => c.method === 'press')).toHaveLength(1)

    // Disabling desktop_ax releases active focus lease immediately
    const beforeDisable = await (await gw.app.request('/api/bots/alice/computer')).json()
    expect(beforeDisable.desktopAx.focusState).toBe('active')
    expect(beforeDisable.desktopAx.activeApp).toBe('Notes')

    const disabledRes = await gw.app.request('/api/bots/alice/computer/desktop-ax', jsonReq({ enabled: false }, 'PATCH'))
    expect(disabledRes.status).toBe(200)
    expect((await disabledRes.json()).desktopAx).toMatchObject({
      enabled: false,
      focusState: 'idle',
      activeApp: null,
    })

    await gw.stopAll()
    db.close()
  })
})
