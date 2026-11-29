import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTurn, type AgentEvents } from '../src/agent.js'
import {
  ensureGroupThread,
  insertMessage,
  listMessages,
  openDb,
  upsertBot,
  type BotRow,
  type MessageRow,
} from '../src/db.js'
import type { AssistantTurn, ChatMsg, ChatOptions, LLM, ToolDef } from '../src/llm.js'
import { groupBriefing } from '../src/prompts.js'
import {
  buildRoomReplyNudge,
  isRoomPassReply,
  MAX_ROOM_REPLY_NUDGES,
  ROOM_REPLY_PASS_TOKEN,
  roomReplyFallbackText,
} from '../src/room-reply-guard.js'
import { createApp } from '../src/server.js'

const chief: BotRow = {
  id: 'chief',
  name: 'Chief',
  role: 'coordinate the team',
  emoji: '🧭',
  soul_path: '',
}

const scout: BotRow = {
  id: 'researcher',
  name: 'Scout',
  role: 'research',
  emoji: '🔎',
  soul_path: '',
}

const ticker: BotRow = {
  id: 'market-watch',
  name: 'Market Watch',
  role: 'pricing and market benchmarks',
  emoji: '📈',
  soul_path: '',
}

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

const textTurn = (content: string | null): AssistantTurn => ({
  content,
  toolCalls: [],
  raw: { role: 'assistant', content },
})

const toolTurn = (name: string, args: Record<string, unknown>, id = 'c1'): AssistantTurn => ({
  content: null,
  toolCalls: [{ id, name, args }],
  raw: {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  },
})

function scriptedLLM(script: AssistantTurn[]) {
  const calls: Array<{ messages: ChatMsg[]; tools: ToolDef[]; opts?: ChatOptions }> = []
  const llm: LLM = {
    async chat(messages, tools, opts) {
      calls.push({ messages: messages.map((m) => ({ ...m })), tools, opts })
      const next = script.shift()
      if (!next) throw new Error('script exhausted')
      return next
    },
  }
  return { llm, calls }
}

function setupGroup(bots: BotRow[] = [scout, ticker, chief]) {
  const db = openDb(':memory:')
  cleanups.push(() => db.close())
  for (const b of bots) upsertBot(db, b)
  const threadId = ensureGroupThread(db, 'group:ops', 'Ops room', bots.map((b) => b.id))
  const posted: MessageRow[] = []
  const events: AgentEvents = { onMessage: (m) => posted.push(m), onStatus: () => {} }
  return { db, threadId, posted, events }
}

describe('room-reply-guard pure helpers & prompt contract', () => {
  it('matches only exact [NO_REPLY] / PASS tokens and never swallows normal prose', () => {
    expect(ROOM_REPLY_PASS_TOKEN).toBe('[NO_REPLY]')
    expect(MAX_ROOM_REPLY_NUDGES).toBe(1)

    for (const token of [
      '[NO_REPLY]',
      '  [no_reply]  ',
      'NO_REPLY',
      'no_reply.',
      '[NO_REPLY]。',
      '[NO_REPLY]！',
      '`[NO_REPLY]`',
      '`[NO_REPLY]`.',
      '**[NO_REPLY]**',
      '__[NO_REPLY]__',
      '"[NO_REPLY]"',
      "'[NO_REPLY]'",
      '```\n[NO_REPLY]\n```',
      '```text\n[NO_REPLY]\n```',
      'PASS',
      '[PASS]',
      '[pass]!',
      '`PASS`',
      '_PASS_',
    ]) {
      expect(isRoomPassReply(token), `expected "${token}" to be pass`).toBe(true)
    }

    for (const normal of [
      '',
      '   ',
      null,
      undefined,
      '****',
      '``',
      'We should pass on vendor B.',
      '**We should pass**',
      'No reply from the vendor yet.',
      'No reply needed from legal.',
      'I will pass this to @researcher.',
      '[NO_REPLY] because this is finance.',
      '**[NO_REPLY]** because this is finance.',
      'NO_REPLY — nothing to add.',
    ]) {
      expect(isRoomPassReply(normal), `expected "${String(normal)}" NOT to be pass`).toBe(false)
    }
  })

  it('builds distinct nudges for empty vs pass token and tool-call vs direct turns', () => {
    expect(buildRoomReplyNudge({ ranToolCall: false, wasPassToken: true })).toContain('[NO_REPLY]')
    expect(buildRoomReplyNudge({ ranToolCall: false, wasPassToken: false })).toMatch(/empty/i)
    expect(buildRoomReplyNudge({ ranToolCall: true, wasPassToken: false })).toMatch(/tools?/i)
    expect(buildRoomReplyNudge({ ranToolCall: true, wasPassToken: true })).toMatch(/tools?/i)
    expect(roomReplyFallbackText('Scout', true)).toContain('Scout')
    expect(roomReplyFallbackText('Scout', false)).toContain('Scout')
  })

  it('reflects canPass in groupBriefing', () => {
    const optionalPrompt = groupBriefing({ title: 'Ops', members: ['Scout', 'Chief'], canPass: true })
    expect(optionalPrompt).toContain('reply with exactly [NO_REPLY]')

    const requiredPrompt = groupBriefing({ title: 'Ops', members: ['Scout', 'Chief'], canPass: false })
    expect(requiredPrompt).toContain('never reply with [NO_REPLY]')
  })
})

describe('runTurn roomReplyGuard behavior', () => {
  it('nudges once in memory when a required group turn returns empty or [NO_REPLY], then posts the recovered reply', async () => {
    for (const badFirst of ['', '[NO_REPLY]']) {
      const { db, threadId, events } = setupGroup()
      insertMessage(db, { threadId, sender: 'user', kind: 'text', content: '@researcher what is the latest?' })
      const { llm, calls } = scriptedLLM([
        textTurn(badFirst),
        textTurn('Latest pricing sheet is ready in /workspace.'),
      ])

      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          group: { title: 'Ops room', members: ['Scout', 'Market Watch', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Your operator asked you directly in the group: "@researcher what is the latest?". Reply in this thread.',
        events,
        { persistUserMessage: false },
      )

      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      // Nudge was injected into the 2nd LLM call, NOT persisted in DB
      const secondCallLast = String(calls[1]!.messages.at(-1)?.content ?? '')
      expect(secondCallLast).toContain('[gateway]')
      const dbMsgs = listMessages(db, threadId)
      const botMsgs = dbMsgs.filter((m) => m.sender === scout.id)
      expect(botMsgs).toHaveLength(1)
      expect(botMsgs[0]!.content).toBe('Latest pricing sheet is ready in /workspace.')
      expect(dbMsgs.some((m) => m.content.includes('[gateway]'))).toBe(false)
    }
  })

  it('posts a visible fallback and stops after MAX_ROOM_REPLY_NUDGES (1) when model keeps failing to reply', async () => {
    const { db, threadId, events } = setupGroup()
    const { llm, calls } = scriptedLLM([textTurn('[NO_REPLY]'), textTurn('')])

    const outcome = await runTurn(
      {
        db,
        llm,
        bot: scout,
        soul: '',
        threadId,
        origin: 'operator',
        group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
        roomReplyGuard: { mode: 'required' },
      },
      'Your operator asked you directly in the group: "status?". Reply in this thread.',
      events,
      { persistUserMessage: false },
    )

    expect(outcome).toBe('replied')
    expect(calls).toHaveLength(2) // initial + exactly 1 nudge, never loops
    const botMsgs = listMessages(db, threadId).filter((m) => m.sender === scout.id)
    expect(botMsgs).toHaveLength(1)
    expect(botMsgs[0]!.content).toBe(roomReplyFallbackText('Scout', false))
  })

  it('allows silent [NO_REPLY] pass in optional mode when no tool ran, posting zero bubbles and calling onPass', async () => {
    const { db, threadId, events, posted } = setupGroup()
    let passed = false
    const { llm, calls } = scriptedLLM([textTurn('[NO_REPLY]')])

    const outcome = await runTurn(
      {
        db,
        llm,
        bot: ticker,
        soul: '',
        threadId,
        origin: 'operator',
        group: { title: 'Ops room', members: ['Scout', 'Market Watch', 'Chief'], canPass: true },
        roomReplyGuard: { mode: 'optional', onPass: () => { passed = true } },
      },
      'Your operator asked the group: "draft the design doc". Answer for your own patch only, in two lines or less — or reply with exactly [NO_REPLY] if this is completely outside your patch.',
      events,
      { persistUserMessage: false },
    )

    expect(outcome).toBe('replied')
    expect(passed).toBe(true)
    expect(calls).toHaveLength(1)
    expect(posted.filter((m) => m.sender === ticker.id)).toHaveLength(0)
    expect(listMessages(db, threadId).filter((m) => m.sender === ticker.id)).toHaveLength(0)
  })

  it('forces a nudge even in optional mode after running a tool (e.g. wiki_search) if the model then returns empty or [NO_REPLY]', async () => {
    const { db, threadId, events } = setupGroup()
    let passed = false
    const { llm, calls } = scriptedLLM([
      toolTurn('wiki_search', { queries: ['globex'] }),
      textTurn(''),
      textTurn('Checked the team wiki: Globex renewal is set for Nov 12.'),
    ])

    const outcome = await runTurn(
      {
        db,
        llm,
        bot: scout,
        soul: '',
        threadId,
        origin: 'operator',
        onWikiTool: () => ({ ok: true, text: 'Globex renews Nov 12', summary: 'searched globex' }),
        group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: true },
        roomReplyGuard: { mode: 'optional', onPass: () => { passed = true } },
      },
      'Your operator asked the group: "when does Globex renew?". Answer for your own patch only.',
      events,
      { persistUserMessage: false },
    )

    expect(outcome).toBe('replied')
    expect(passed).toBe(false)
    expect(calls).toHaveLength(3)
    const botText = listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind === 'text')
    expect(botText).toHaveLength(1)
    expect(botText[0]!.content).toBe('Checked the team wiki: Globex renewal is set for Nov 12.')
  })

  it('does not nudge again and suppresses literal [NO_REPLY] when bot already posted a visible card (report / approval / question)', async () => {
    // 1. Report card followed by empty string
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('message_user', {
          kind: 'report',
          payload: { lines: [{ system: 'Wiki', result: 'checked', count: '2 pages' }], closing: 'All clear.' },
        }),
        textTurn(''),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Check status.',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2) // tool call + empty final -> no extra nudge!
      const msgs = listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind !== 'activity')
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.kind).toBe('report')
    }

    // 2. Approval request followed by [NO_REPLY]
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('hold_for_approval', {
          action: 'send follow-up email',
          detail: 'Draft to globex@example.com',
          kind: 'email',
          target: 'globex@example.com',
        }),
        textTurn('[NO_REPLY]'),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          onApproval: async () => ({ approvalId: 42 }),
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Send the follow-up.',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      const msgs = listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind !== 'activity')
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.kind).toBe('approval_request')
    }

    // 3. ask_operator question followed by empty
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('ask_operator', {
          question: 'Which region first?',
          options: ['APAC', 'EMEA'],
        }),
        textTurn(''),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Pick rollout order.',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      const msgs = listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind !== 'activity')
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.kind).toBe('question')
    }
    // 4. create_dispatch_plan followed by [NO_REPLY] suppresses literal token without nudging
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('create_dispatch_plan', {
          title: 'Weekly rollout',
          steps: [{ id: 's1', botId: scout.id, title: 'Research', instructions: 'Gather data' }],
        }),
        textTurn('[NO_REPLY]'),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: chief,
          soul: '',
          threadId,
          origin: 'operator',
          onCreateDispatchPlan: async () => ({
            ok: true,
            plan: {
              id: 'dp-1',
              threadId,
              createdBy: chief.id,
              title: 'Weekly rollout',
              status: 'draft',
              sourceTainted: false,
              messageId: null,
              error: '',
              createdAt: Date.now(),
              startedAt: null,
              finishedAt: null,
              steps: [],
            },
          }),
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Build a rollout plan.',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      expect(listMessages(db, threadId).filter((m) => m.sender === chief.id && m.kind === 'text')).toHaveLength(0)
    }
  })
})

describe('startGroupRound room-reply-guard integration', () => {
  it('suppresses out-of-patch [NO_REPLY] while keeping in-patch reply and Chief dispatch table', async () => {
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    for (const b of [scout, ticker, chief]) upsertBot(db, b)
    const threadId = ensureGroupThread(db, 'group:ops', 'Ops', [scout.id, ticker.id, chief.id])

    const scoutLlm = scriptedLLM([textTurn('Research brief is ready for review.')])
    const tickerLlm = scriptedLLM([textTurn('[NO_REPLY]')])
    const chiefLlm = scriptedLLM([textTurn('✓ Brief → @researcher · today\nOne thing needs you: review the brief.')])
    const map: Record<string, LLM> = {
      [scout.id]: scoutLlm.llm,
      [ticker.id]: tickerLlm.llm,
      [chief.id]: chiefLlm.llm,
    }

    const gw = createApp({
      db,
      llm: chiefLlm.llm,
      llmFor: (id) => ({ llm: map[id]!, vision: false }),
      chiefId: chief.id,
    })
    cleanups.push(() => gw.stopAll())

    const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Quick update on the research brief?' }),
    })
    expect(res.status).toBe(202)

    await vi.waitFor(() => {
      expect(listMessages(db, threadId).filter((m) => m.sender === chief.id)).toHaveLength(1)
    })

    expect(listMessages(db, threadId).filter((m) => m.sender === scout.id)).toHaveLength(1)
    expect(listMessages(db, threadId).filter((m) => m.sender === ticker.id)).toHaveLength(0)
    const chiefPrompt = String(chiefLlm.calls[0]!.messages.at(-1)?.content ?? '')
    expect(chiefPrompt).toContain('Everyone else has reported above')
  })

  it('recovers a @mentioned teammate that first emits [NO_REPLY]', async () => {
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    for (const b of [scout, ticker, chief]) upsertBot(db, b)
    const threadId = ensureGroupThread(db, 'group:ops', 'Ops', [scout.id, ticker.id, chief.id])

    const scoutScript = scriptedLLM([textTurn('[NO_REPLY]'), textTurn('Scout here — the brief is on track.')])
    const gw = createApp({
      db,
      llm: scoutScript.llm,
      llmFor: (id) => ({ llm: id === scout.id ? scoutScript.llm : scriptedLLM([]).llm, vision: false }),
      chiefId: chief.id,
    })
    cleanups.push(() => gw.stopAll())

    const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '@researcher how is the brief?' }),
    })
    expect(res.status).toBe(202)

    await vi.waitFor(() => {
      const botMsgs = listMessages(db, threadId).filter((m) => m.sender === scout.id)
      expect(botMsgs).toHaveLength(1)
    })
    const msgs = listMessages(db, threadId).filter((m) => m.sender !== 'user')
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.content).toBe('Scout here — the brief is on track.')
    expect(scoutScript.calls).toHaveLength(2)
  })

  it('suppresses [NO_REPLY] bubbles on unmentioned broadcast and adapts Chief prompt when everyone else passes', async () => {
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    for (const b of [scout, ticker, chief]) upsertBot(db, b)
    const threadId = ensureGroupThread(db, 'group:ops', 'Ops', [scout.id, ticker.id, chief.id])

    const scoutLlm = scriptedLLM([textTurn('[NO_REPLY]')])
    const tickerLlm = scriptedLLM([textTurn('[NO_REPLY]')])
    const chiefLlm = scriptedLLM([textTurn('I will handle this directly and circle back by 5pm.')])
    const map: Record<string, LLM> = {
      [scout.id]: scoutLlm.llm,
      [ticker.id]: tickerLlm.llm,
      [chief.id]: chiefLlm.llm,
    }

    const gw = createApp({
      db,
      llm: chiefLlm.llm,
      llmFor: (id) => ({ llm: map[id]!, vision: false }),
      chiefId: chief.id,
    })
    cleanups.push(() => gw.stopAll())

    const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Can someone coordinate Friday offsite catering?' }),
    })
    expect(res.status).toBe(202)

    await vi.waitFor(() => {
      expect(listMessages(db, threadId).filter((m) => m.sender === chief.id)).toHaveLength(1)
    })

    // Zero bubbles from Scout or Market Watch
    expect(listMessages(db, threadId).filter((m) => m.sender === scout.id)).toHaveLength(0)
    expect(listMessages(db, threadId).filter((m) => m.sender === ticker.id)).toHaveLength(0)

    // Chief received the all-passed prompt rather than "Everyone else has reported above"
    const chiefPrompt = String(chiefLlm.calls[0]!.messages.at(-1)?.content ?? '')
    expect(chiefPrompt).toContain('No other teammates had anything to add')
    expect(chiefPrompt).not.toContain('Everyone else has reported above')
    expect(String(chiefLlm.calls[0]!.messages[0]?.content ?? '')).toContain('never reply with [NO_REPLY]')
  })

  it('prevents all-silent rounds in a group WITHOUT Chief by running a required fallback on the first member', async () => {
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    for (const b of [scout, ticker]) upsertBot(db, b)
    const threadId = ensureGroupThread(db, 'group:no-chief', 'Peers', [scout.id, ticker.id])

    const scoutLlm = scriptedLLM([
      textTurn('[NO_REPLY]'), // initial optional broadcast
      textTurn('Neither of us owns catering directly, so I can gather 3 local options for you.'), // required fallback
    ])
    const tickerLlm = scriptedLLM([textTurn('[NO_REPLY]')])
    const map: Record<string, LLM> = {
      [scout.id]: scoutLlm.llm,
      [ticker.id]: tickerLlm.llm,
    }

    const gw = createApp({
      db,
      llm: scoutLlm.llm,
      llmFor: (id) => ({ llm: map[id]!, vision: false }),
      chiefId: chief.id, // chief is NOT a member of this group
    })
    cleanups.push(() => gw.stopAll())

    const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Who can look up catering options?' }),
    })
    expect(res.status).toBe(202)

    await vi.waitFor(() => {
      const nonUser = listMessages(db, threadId).filter((m) => m.sender !== 'user')
      expect(nonUser).toHaveLength(1)
    })

    const nonUser = listMessages(db, threadId).filter((m) => m.sender !== 'user')
    expect(nonUser[0]!.sender).toBe(scout.id)
    expect(nonUser[0]!.content).toBe('Neither of us owns catering directly, so I can gather 3 local options for you.')
    expect(scoutLlm.calls).toHaveLength(2)
    expect(String(scoutLlm.calls[1]!.messages.at(-1)?.content ?? '')).toContain('Everyone else passed')
  })

  it('I5: excludes errored turns from spokeCount and selects a healthy passer (never a broken bot) for no-Chief fallback', async () => {
    // 1. No-Chief group: Scout throws error, Market Watch passes -> fallback runs on healthy Market Watch
    {
      const db = openDb(':memory:')
      cleanups.push(() => db.close())
      for (const b of [scout, ticker]) upsertBot(db, b)
      const threadId = ensureGroupThread(db, 'group:no-chief-err', 'Peers', [scout.id, ticker.id])

      let scoutCalls = 0
      const failingScoutLlm: LLM = {
        async chat() {
          scoutCalls++
          throw new Error('Upstream 503')
        },
      }
      const tickerLlm = scriptedLLM([
        textTurn('[NO_REPLY]'),
        textTurn('Market Watch stepping in since Scout errored: I can take this.'),
      ])
      const map: Record<string, LLM> = {
        [scout.id]: failingScoutLlm,
        [ticker.id]: tickerLlm.llm,
      }

      const gw = createApp({
        db,
        llm: tickerLlm.llm,
        llmFor: (id) => ({ llm: map[id]!, vision: false }),
        chiefId: chief.id,
      })
      cleanups.push(() => gw.stopAll())

      const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Who can handle this?' }),
      })
      expect(res.status).toBe(202)

      await vi.waitFor(() => {
        expect(listMessages(db, threadId).filter((m) => m.sender === ticker.id)).toHaveLength(1)
      })
      expect(scoutCalls).toBe(1) // broken Scout was NEVER re-selected for fallback
      expect(tickerLlm.calls).toHaveLength(2)
      expect(listMessages(db, threadId).find((m) => m.sender === ticker.id)?.content).toBe(
        'Market Watch stepping in since Scout errored: I can take this.',
      )
    }

    // 2. Chief group: Scout errors, Market Watch passes -> Chief gets all-passed prompt (spokeCount === 0)
    {
      const db = openDb(':memory:')
      cleanups.push(() => db.close())
      for (const b of [scout, ticker, chief]) upsertBot(db, b)
      const threadId = ensureGroupThread(db, 'group:chief-err', 'Ops', [scout.id, ticker.id, chief.id])

      const failingScoutLlm: LLM = {
        async chat() {
          throw new Error('Upstream 503')
        },
      }
      const tickerLlm = scriptedLLM([textTurn('[NO_REPLY]')])
      const chiefLlm = scriptedLLM([textTurn('I will pick this up directly.')])
      const map: Record<string, LLM> = {
        [scout.id]: failingScoutLlm,
        [ticker.id]: tickerLlm.llm,
        [chief.id]: chiefLlm.llm,
      }

      const gw = createApp({
        db,
        llm: chiefLlm.llm,
        llmFor: (id) => ({ llm: map[id]!, vision: false }),
        chiefId: chief.id,
      })
      cleanups.push(() => gw.stopAll())

      const res = await gw.app.request(`/api/threads/${threadId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Anyone on this?' }),
      })
      expect(res.status).toBe(202)

      await vi.waitFor(() => {
        expect(listMessages(db, threadId).filter((m) => m.sender === chief.id)).toHaveLength(1)
      })
      const chiefPrompt = String(chiefLlm.calls[0]!.messages.at(-1)?.content ?? '')
      expect(chiefPrompt).toContain('No other teammates had anything to add')
      expect(chiefPrompt).not.toContain('Everyone else has reported above')
    }
  })
})

describe('room-reply-guard I7 & M2 edge regressions', () => {
  it('I7.1: enforces toolChoice="none" when the room-reply nudge borrows the final step at maxSteps', async () => {
    const { db, threadId, events } = setupGroup()
    const { llm, calls } = scriptedLLM([
      toolTurn('wiki_search', { queries: ['globex'] }),
      textTurn(''),
      textTurn('Found Globex notes in the wiki.'),
    ])

    const outcome = await runTurn(
      {
        db,
        llm,
        bot: scout,
        soul: '',
        threadId,
        origin: 'operator',
        maxSteps: 2,
        onWikiTool: () => ({ ok: true, text: 'Globex notes', summary: 'wiki_search' }),
        group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
        roomReplyGuard: { mode: 'required' },
      },
      'Check Globex.',
      events,
      { persistUserMessage: false },
    )

    expect(outcome).toBe('replied')
    expect(calls).toHaveLength(3)
    expect(calls[1]!.opts?.toolChoice).toBeUndefined()
    expect(calls[2]!.opts?.toolChoice).toBe('none')
    const botMsgs = listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind === 'text')
    expect(botMsgs).toHaveLength(1)
    expect(botMsgs[0]!.content).toBe('Found Globex notes in the wiki.')
  })

  it('I7.2: suppresses literal [NO_REPLY] without nudging after delegate_background_task and propose_memory_rule cards', async () => {
    // 1. delegate_background_task -> [NO_REPLY]
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('delegate_background_task', { title: 'Deep audit', instructions: 'Audit all links' }),
        textTurn('[NO_REPLY]'),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          onDelegateBackgroundTask: async () => ({
            ok: true,
            task: {
              id: 'bg-1',
              botId: scout.id,
              threadId,
              title: 'Deep audit',
              instructions: 'Audit all links',
              status: 'queued',
              stepCount: 0,
              lastStep: '',
              usesBrowser: false,
              sourceTainted: false,
              steps: [],
              summary: '',
              error: '',
              messageId: null,
              createdAt: Date.now(),
              startedAt: null,
              finishedAt: null,
            },
          }),
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Run a deep audit.',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      expect(listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind === 'text')).toHaveLength(0)
    }

    // 2. propose_memory_rule (created: true) -> [NO_REPLY]
    {
      const { db, threadId, events } = setupGroup()
      const { llm, calls } = scriptedLLM([
        toolTurn('propose_memory_rule', { rule: 'Always CC finance on quotes.', reason: 'Recurring request' }),
        textTurn('[NO_REPLY]'),
      ])
      const outcome = await runTurn(
        {
          db,
          llm,
          bot: scout,
          soul: '',
          threadId,
          origin: 'operator',
          onProposeMemoryRule: async () => {
            const msg = insertMessage(db, {
              threadId,
              sender: scout.id,
              kind: 'rule_proposal',
              content: 'Always CC finance on quotes.',
            })
            return {
              created: true,
              proposal: {
                id: 1,
                botId: scout.id,
                threadId,
                rule: 'Always CC finance on quotes.',
                reason: 'Recurring request',
                source: 'agent',
                sourceTainted: false,
                status: 'pending',
                messageId: msg.id,
                createdAt: Date.now(),
                resolvedAt: null,
              },
              message: msg,
            }
          },
          group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
          roomReplyGuard: { mode: 'required' },
        },
        'Notice any recurring rule?',
        events,
        { persistUserMessage: false },
      )
      expect(outcome).toBe('replied')
      expect(calls).toHaveLength(2)
      expect(listMessages(db, threadId).filter((m) => m.sender === scout.id && m.kind === 'text')).toHaveLength(0)
    }
  })

  it('M2: omits [NO_REPLY] from closeOut paused notice lead when roomReplyGuard is active', async () => {
    const { db, threadId, events } = setupGroup()
    const { llm } = scriptedLLM([
      toolTurn('wiki_search', { queries: ['alpha'] }, 'c1'),
      textTurn('[NO_REPLY]'), // closeOut wrap-up response at maxSteps = 1
    ])

    const outcome = await runTurn(
      {
        db,
        llm,
        bot: scout,
        soul: '',
        threadId,
        origin: 'operator',
        maxSteps: 1,
        onWikiTool: () => ({ ok: true, text: 'Alpha info', summary: 'wiki_search' }),
        group: { title: 'Ops room', members: ['Scout', 'Chief'], canPass: false },
        roomReplyGuard: { mode: 'required' },
      },
      'Check Alpha.',
      events,
      { persistUserMessage: false },
    )

    expect(outcome).toBe('limit')
    const pausedMsg = listMessages(db, threadId).find((m) => m.sender === scout.id && m.kind === 'text')
    expect(pausedMsg).toBeDefined()
    expect(pausedMsg!.content).not.toContain('[NO_REPLY]')
    expect((pausedMsg!.payload as { lead?: string } | null)?.lead).toBeUndefined()
  })
})
