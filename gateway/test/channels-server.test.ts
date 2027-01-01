import { describe, expect, it, vi } from 'vitest'
import { createChannelManager } from '../src/channels/manager.js'
import { handlesMatch } from '../src/channels/store.js'
import type { ChannelAdapter } from '../src/channels/types.js'
import { ensureDmThread, openDb, upsertBot } from '../src/db.js'
import { searchAccessibleHistoryRrf, searchBotHistory } from '../src/history-search.js'
import type { AssistantTurn, ChatMsg, LLM, ToolDef } from '../src/llm.js'
import { createApp } from '../src/server.js'

function createMockImessageHarness() {
  const sendCalls: { to: string; text: string; chatGuid?: string }[] = []
  let failSendAs: 'ok' | 'uncertain' = 'ok'

  const makeAdapter = (channelId: string): ChannelAdapter => ({
    channelId,
    kind: 'imessage',
    driver: 'macos_local',
    connect: async () => ({
      ok: true,
      status: 'connected',
      permissions: { fullDiskAccess: 'granted', automationMessages: 'granted' },
      platformSupported: true,
    }),
    disconnect: async () => {},
    status: () => ({
      ok: true,
      status: 'connected',
      permissions: { fullDiskAccess: 'granted', automationMessages: 'granted' },
      platformSupported: true,
    }),
    healthCheck: async () => ({
      ok: true,
      status: 'connected',
      permissions: { fullDiskAccess: 'granted', automationMessages: 'granted' },
      platformSupported: true,
    }),
    onMessage: () => () => {},
    listChats: async () => [
      {
        chatId: 'iMessage;-;+14155550101',
        handle: '+14155550101',
        displayName: 'Alice',
        isGroup: false,
        service: 'iMessage',
        lastMessageAt: 1_700_000_000_000,
        lastMessagePreview: 'Can we move dinner to 8pm?',
      },
      {
        chatId: 'iMessage;-;+14155559999',
        handle: '+14155559999',
        displayName: 'Unlisted Contact',
        isGroup: false,
        service: 'iMessage',
        lastMessageAt: 1_700_000_001_000,
        lastMessagePreview: 'Top secret family text',
      },
    ],
    readMessages: async (chatId) => [
      {
        externalId: 'm-1',
        chatId,
        senderId: '+14155550101',
        isFromMe: false,
        text: 'Your code is 778899. Also can we move dinner to 8pm?',
        attachments: [],
        timestamp: 1_700_000_000_000,
      },
    ],
    resolveVerifiedTarget: async (to) => {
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
          displayName: 'Unlisted Contact',
          isGroup: false,
          service: 'iMessage',
        }
      }
      return null
    },
    sendMessage: async (input) => {
      sendCalls.push({ to: input.to, text: input.text, ...(input.chatGuid ? { chatGuid: input.chatGuid } : {}) })
      if (failSendAs === 'uncertain') {
        return { status: 'uncertain', detail: 'Messages.app AppleEvent timed out' }
      }
      return { status: 'succeeded', summary: `Sent iMessage to ${input.to}` }
    },
  })

  return {
    sendCalls,
    setFailMode: (mode: 'ok' | 'uncertain') => { failSendAs = mode },
    makeAdapter,
  }
}

describe('channels server end-to-end: API, tool grants, OTP taint, frozen editable approvals', () => {
  it('rejects unsupported settings and invalid grants without changing existing access', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'sorter', name: 'Sorter', emoji: '', role: '', soul_path: '' })
    const harness = createMockImessageHarness()
    const channelManager = createChannelManager({ db, platform: 'darwin', createAdapter: (acc) => harness.makeAdapter(acc.id) })
    const gateway = createApp({ db, llm: { chat: vi.fn() }, channelManager, channelPlatform: 'darwin' })
    const write = (method: string, path: string, body: unknown) => gateway.app.request(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    for (const settings of [
      { kind: 'whatsapp' }, { driver: false }, { operatorHandles: ['+14155550101'] },
      { botGrants: [{ botId: 'unknown', canRead: true, canSend: true }] },
    ]) {
      expect((await write('POST', '/api/channels', { kind: 'imessage', ...settings })).status).toBe(400)
    }
    expect(channelManager.snapshot().channels).toEqual([])
    const created = await write('POST', '/api/channels', {
      kind: 'imessage', allowlist: ['+14155550101'],
      botGrants: [{ botId: 'sorter', canRead: true, canSend: false }],
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const before = channelManager.snapshot()
    for (const patch of [
      { allowlist: [null] }, { allowGroups: 'yes' }, { label: 'broken\nlabel' },
      { allowlist: [], botGrants: [{ botId: 'sorter', canRead: false, canSend: true }] },
      { allowlist: [], botGrants: [{ botId: 'sorter', canRead: 'false', canSend: true }] },
    ]) {
      expect((await write('PATCH', `/api/channels/${id}`, patch)).status).toBe(400)
    }
    const grant = { channelId: id, canRead: true, canSend: true }
    for (const grants of [[grant, grant], [{ ...grant, channelId: 'unknown' }]]) {
      expect((await write('PUT', '/api/bots/sorter/channels', { grants })).status).toBe(400)
    }
    expect(channelManager.snapshot()).toEqual(before)
    const reconnect = vi.spyOn(channelManager, 'ensureAdapter')
    expect((await write('PATCH', `/api/channels/${id}`, { botGrants: [] })).status).toBe(200)
    expect(reconnect).not.toHaveBeenCalled()
    expect((await write('PATCH', `/api/channels/${id}`, { pollIntervalMs: 7000 })).status).toBe(200)
    expect(reconnect).toHaveBeenCalledExactlyOnceWith(id)
    for (const url of ['/api/channels', `/api/channels/${id}/chats`, '/api/bots/sorter/channels']) {
      expect((await gateway.app.request(url)).headers.get('Cache-Control')).toBe('no-store')
    }
    await gateway.stopAll()
    db.close()
  })

  it('enforces zero-default grants, OTP redaction, allowlist checks, inline edit-and-approve, and blocks standing rules', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'chief', name: 'Chief', emoji: '🧭', role: 'Chief of staff', soul_path: '' })
    upsertBot(db, { id: 'sorter', name: 'Sorter', emoji: '📥', role: 'Inbox & messages', soul_path: '' })
    ensureDmThread(db, 'chief')
    ensureDmThread(db, 'sorter')

    const harness = createMockImessageHarness()
    const channelManager = createChannelManager({
      db,
      platform: 'darwin',
      createAdapter: (acc) => harness.makeAdapter(acc.id),
    })

    const observedToolSets: { botHint: string; names: string[] }[] = []
    let llmCallIdx = 0
    const llm: LLM = {
      chat: vi.fn(async (messages: ChatMsg[], tools: ToolDef[]): Promise<AssistantTurn> => {
        llmCallIdx++
        const sys = String(messages[0]?.content ?? '')
        const botHint = sys.includes('You are Sorter') ? 'sorter' : 'chief'
        observedToolSets.push({ botHint, names: tools.map((t) => t.function.name) })

        if (botHint === 'chief') {
          return { content: 'No channels here.', toolCalls: [], raw: { role: 'assistant', content: 'No channels here.' } }
        }

        // Sorter turn 1: read Alice's chat -> check OTP redaction -> then call channel_send_message
        if (llmCallIdx === 2) {
          return {
            content: '',
            toolCalls: [{ id: 'tc-read', name: 'channel_read_messages', args: { chat: '+14155550101' } }],
            raw: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc-read', type: 'function', function: { name: 'channel_read_messages', arguments: JSON.stringify({ chat: '+14155550101' }) } }],
            },
          }
        }
        if (llmCallIdx === 3) {
          // Verify OTP was redacted in the tool output fed to the model
          const toolResultMsg = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc-read')
          expect(String(toolResultMsg?.content ?? '')).not.toContain('778899')
          expect(String(toolResultMsg?.content ?? '')).toContain('[redacted-otp]')
          expect(String(toolResultMsg?.content ?? '')).toContain('move dinner to 8pm')

          return {
            content: '',
            toolCalls: [
              { id: 'tc-send-blocked', name: 'channel_send_message', args: { to: '+14155559999', text: 'Hi unlisted' } },
              { id: 'tc-send-ok', name: 'channel_send_message', args: { to: '+14155550101', text: '8pm works great!' } },
            ],
            raw: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'tc-send-blocked', type: 'function', function: { name: 'channel_send_message', arguments: JSON.stringify({ to: '+14155559999', text: 'Hi unlisted' }) } },
                { id: 'tc-send-ok', type: 'function', function: { name: 'channel_send_message', arguments: JSON.stringify({ to: '+14155550101', text: '8pm works great!' }) } },
              ],
            },
          }
        }
        if (llmCallIdx === 4) {
          const blockedRes = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc-send-blocked')
          expect(String(blockedRes?.content ?? '')).toMatch(/allowlist/i)
          return {
            content: 'Held your reply to Alice for approval.',
            toolCalls: [],
            raw: { role: 'assistant', content: 'Held your reply to Alice for approval.' },
          }
        }
        return {
          content: 'Done! Sent the edited iMessage to Alice.',
          toolCalls: [],
          raw: { role: 'assistant', content: 'Done! Sent the edited iMessage to Alice.' },
        }
      }),
    }

    const gateway = createApp({ db, llm, channelManager, channelPlatform: 'darwin' })

    // 1. Create iMessage channel with allowlist containing only Alice and grant Sorter read+send
    const createRes = await gateway.app.request('/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'imessage',
        label: 'Mac iMessage',
        allowlist: ['+1 (415) 555-0101'],
        botGrants: [{ botId: 'sorter', canRead: true, canSend: true }],
      }),
    })
    expect(createRes.status).toBe(201)
    const createdBody = (await createRes.json()) as { id: string; state: { channels: { status: string; allowlist: string[] }[] } }
    expect(createdBody.state.channels[0]!.status).toBe('connected')
    expect(createdBody.state.channels[0]!.allowlist).toEqual(['+14155550101'])

    // Operator chat discovery returns handles only (never previews)
    const chatsRes = await gateway.app.request(`/api/channels/${createdBody.id}/chats`)
    expect(chatsRes.status).toBe(200)
    const chatsJson = (await chatsRes.json()) as { chats: { handle: string; lastMessagePreview?: string }[] }
    expect(chatsJson.chats).toHaveLength(2)
    expect(chatsJson.chats[0]!.lastMessagePreview).toBeUndefined()

    // ComputerPanel endpoint surfaces channels & grants per teammate
    const compSorter = await (await gateway.app.request('/api/bots/sorter/computer')).json() as {
      channels: { id: string; canRead: boolean; canSend: boolean }[]
    }
    expect(compSorter.channels).toEqual([expect.objectContaining({ id: createdBody.id, canRead: true, canSend: true })])

    // 2. Unauthorized bot (Chief) must NOT see any channel_* tools
    const chiefMsgRes = await gateway.app.request('/api/threads/dm:chief/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check my messages' }),
    })
    expect(chiefMsgRes.status).toBe(202)
    await vi.waitFor(() => expect(observedToolSets.length).toBeGreaterThanOrEqual(1))
    expect(observedToolSets[0]!.names).not.toContain('channel_list_chats')
    expect(observedToolSets[0]!.names).not.toContain('channel_send_message')

    // 3. Authorized bot (Sorter) sees all 3 tools, reads redacted OTP, blocks unlisted send, holds Alice send
    const sorterMsgRes = await gateway.app.request('/api/threads/dm:sorter/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check Alice on iMessage and reply' }),
    })
    expect(sorterMsgRes.status).toBe(202)
    await vi.waitFor(() => expect(llmCallIdx).toBe(4))
    expect(observedToolSets[1]!.names).toContain('channel_list_chats')
    expect(observedToolSets[1]!.names).toContain('channel_read_messages')
    expect(observedToolSets[1]!.names).toContain('channel_send_message')

    // Verify nothing has been sent yet and approval card has editable channel_send payload with canRemember=false
    expect(harness.sendCalls).toHaveLength(0)
    const threadMsgs = await (await gateway.app.request('/api/threads/dm:sorter/messages')).json() as {
      kind: string
      payload?: { approvalId?: number; canRemember?: boolean; editable?: { kind: string; text: string; to: string } }
    }[]
    const approvalMsg = threadMsgs.find((m) => m.kind === 'approval_request')
    expect(approvalMsg).toBeDefined()
    expect(approvalMsg!.payload?.canRemember).toBe(false)
    expect(approvalMsg!.payload).toMatchObject({ channelData: true })
    expect(searchBotHistory(db, {
      botId: 'sorter', currentThreadId: 'dm:sorter', query: '8pm',
    }).hasWebhookHit).toBe(true)
    expect(searchAccessibleHistoryRrf(db, { botId: 'sorter', queries: ['8pm'] }).hasUntrustedHit).toBe(true)
    expect(JSON.stringify(threadMsgs)).not.toContain('778899')
    expect(JSON.stringify(threadMsgs)).not.toContain('move dinner')
    expect(approvalMsg!.payload?.editable).toEqual({
      kind: 'channel_send',
      channelKind: 'imessage',
      channelLabel: 'Mac iMessage',
      to: '+14155550101',
      text: '8pm works great!',
    })

    const approvalId = approvalMsg!.payload!.approvalId!

    const reaction = await gateway.app.request('/api/threads/dm:sorter/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '👍' }),
    })
    expect(reaction.status).toBe(409)
    expect(await reaction.json()).toMatchObject({ code: 'approval_card_required' })
    for (const edit of [
      { text: 'yes', to: '+14155559999' }, { text: 'bad\0text' }, { text: ' ' }, { text: 'a'.repeat(8001) },
    ]) {
      const invalid = await gateway.app.request(`/api/approvals/${approvalId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', edit: { kind: 'channel_send', ...edit } }),
      })
      expect(invalid.status).toBe(400)
    }

    // 4. Attempting to save a standing rule on a channel send is rejected (400)
    const rememberAttempt = await gateway.app.request(`/api/approvals/${approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', remember: 'always' }),
    })
    expect(rememberAttempt.status).toBe(400)
    expect(harness.sendCalls).toHaveLength(0)

    // 5. Operator edits the text inline and approves -> gateway sends exact edited text
    const approveRes = await gateway.app.request(`/api/approvals/${approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        decision: 'approve',
        edit: { kind: 'channel_send', text: '8:15pm works even better!' },
      }),
    })
    expect(approveRes.status).toBe(202)
    const duplicate = await gateway.app.request(`/api/approvals/${approvalId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
    })
    expect(duplicate.status).toBe(409)
    expect(harness.sendCalls).toEqual([
      {
        to: '+14155550101',
        chatGuid: 'iMessage;-;+14155550101',
        text: '8:15pm works even better!',
      },
    ])

    await vi.waitFor(() => expect(llmCallIdx).toBe(5))

    await gateway.stopAll()
    db.close()
  })

  it('blocks frozen send when canSend is revoked before approval and surfaces uncertain outcomes without retry', async () => {
    const db = openDb(':memory:')
    upsertBot(db, { id: 'sorter', name: 'Sorter', emoji: '📥', role: 'Inbox & messages', soul_path: '' })
    ensureDmThread(db, 'sorter')

    const harness = createMockImessageHarness()
    const channelManager = createChannelManager({
      db,
      platform: 'darwin',
      createAdapter: (acc) => harness.makeAdapter(acc.id),
    })

    let callCount = 0
    const llm: LLM = {
      chat: vi.fn(async (): Promise<AssistantTurn> => {
        callCount++
        if (callCount === 1 || callCount === 3) {
          return {
            content: '',
            toolCalls: [{ id: `tc-${callCount}`, name: 'channel_send_message', args: { to: '+14155550101', text: `Ping #${callCount}` } }],
            raw: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: `tc-${callCount}`, type: 'function', function: { name: 'channel_send_message', arguments: JSON.stringify({ to: '+14155550101', text: `Ping #${callCount}` }) } }],
            },
          }
        }
        return { content: 'Held.', toolCalls: [], raw: { role: 'assistant', content: 'Held.' } }
      }),
    }

    const gateway = createApp({ db, llm, channelManager, channelPlatform: 'darwin' })

    const createRes = await gateway.app.request('/api/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'imessage',
        label: 'Mac iMessage',
        allowlist: ['+14155550101'],
        botGrants: [{ botId: 'sorter', canRead: true, canSend: true }],
      }),
    })
    const { id: channelId } = (await createRes.json()) as { id: string }

    // Turn 1: create pending approval, then downgrade Sorter to read-only before approving
    await gateway.app.request('/api/threads/dm:sorter/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Ping Alice' }),
    })
    await vi.waitFor(() => expect(callCount).toBe(2))

    await gateway.app.request('/api/bots/sorter/channels', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grants: [{ channelId, canRead: true, canSend: false }] }),
    })

    const msgs1 = await (await gateway.app.request('/api/threads/dm:sorter/messages')).json() as {
      kind: string
      payload?: { approvalId?: number; executionStatus?: string }
    }[]
    const firstApprovalId = msgs1.find((m) => m.kind === 'approval_request')!.payload!.approvalId!
    const approve1 = await gateway.app.request(`/api/approvals/${firstApprovalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(approve1.status).toBe(202)
    expect(harness.sendCalls).toHaveLength(0)

    const msgs1After = await (await gateway.app.request('/api/threads/dm:sorter/messages')).json() as {
      kind: string
      payload?: { approvalId?: number; executionStatus?: string }
    }[]
    expect(
      msgs1After.find((m) => m.kind === 'approval_request' && m.payload?.approvalId === firstApprovalId)?.payload?.executionStatus,
    ).toBe('failed')

    // Turn 2: re-grant send, simulate uncertain timeout -> single send attempt, executionStatus = uncertain
    await gateway.app.request('/api/bots/sorter/channels', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grants: [{ channelId, canRead: true, canSend: true }] }),
    })
    harness.setFailMode('uncertain')

    await gateway.app.request('/api/threads/dm:sorter/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Ping Alice again' }),
    })
    await vi.waitFor(() => expect(callCount).toBe(4))

    const msgs2 = await (await gateway.app.request('/api/threads/dm:sorter/messages')).json() as {
      kind: string
      payload?: { approvalId?: number; executionStatus?: string }
    }[]
    const secondApprovalId = msgs2.filter((m) => m.kind === 'approval_request').at(-1)!.payload!.approvalId!
    await gateway.app.request(`/api/approvals/${secondApprovalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(harness.sendCalls).toHaveLength(1)

    const msgs2After = await (await gateway.app.request('/api/threads/dm:sorter/messages')).json() as {
      kind: string
      payload?: { approvalId?: number; executionStatus?: string }
    }[]
    expect(
      msgs2After.find((m) => m.kind === 'approval_request' && m.payload?.approvalId === secondApprovalId)?.payload?.executionStatus,
    ).toBe('uncertain')

    await gateway.stopAll()
    db.close()
  })
})
