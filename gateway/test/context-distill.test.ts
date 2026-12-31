import { describe, expect, it, vi } from 'vitest'
import { distillThreadContext } from '../src/context-distill.js'
import { insertMessage, listMessages, openDb, usageSince } from '../src/db.js'
import { createFeedItem, createFeedTopic, listTodos } from '../src/feed/store.js'
import { searchBotHistory } from '../src/history-search.js'
import { MAX_DAILY_CUSTOM_FEED_ITEMS } from '../src/feed/types.js'
import { createHub } from '../src/hub.js'
import type { LLM } from '../src/llm.js'
import { createApp } from '../src/server.js'

function seedDb() {
  const db = openDb(':memory:')
  db.prepare(`INSERT INTO bots (id, name, role, emoji, soul_path, created_at) VALUES ('chief', 'Chief', 'Chief of Staff', '🧠', '', 1)`).run()
  db.prepare(`INSERT INTO bots (id, name, role, emoji, soul_path, created_at) VALUES ('scout', 'Scout', 'Research', '🔎', '', 2)`).run()
  db.prepare(`INSERT INTO threads (id, kind, bot_id, title, created_at) VALUES ('dm:chief', 'dm', 'chief', 'Chief', 1)`).run()
  db.prepare(`INSERT INTO threads (id, kind, bot_id, title, created_at) VALUES ('dm:scout', 'dm', 'scout', 'Scout', 2)`).run()
  return db
}

describe('conversation context auto-distillation and ambient continuous custom Feed', () => {
  it.each([10, 20])('meters automatic and manual organization against the same %i-token budget', async (dailyTokens) => {
    const db = seedDb()
    const priorities: Array<string | undefined> = []
    const llm: LLM = {
      async chat(_, _tools, options) {
        priorities.push(options?.priority)
        return { content: '{}', toolCalls: [], raw: { role: 'assistant', content: '{}' }, usage: { prompt: 8, completion: 2, cached: 1 } }
      },
    }
    let time = Date.parse('2026-12-01T15:59:00Z')
    const gw = createApp({ db, llm, dailyTokens, autoDistill: true, timeZone: 'Asia/Shanghai', now: () => new Date(time) })
    const res = await gw.app.request('/api/threads/dm:scout/messages', {
      method: 'POST', body: JSON.stringify({ text: 'Please review the report.' }),
    })
    expect(res.status).toBe(202)
    await vi.waitFor(() => expect(gw.isBusy('scout')).toBe(false))
    await gw.app.request('/api/feed/distill', { method: 'POST' })
    expect(priorities).toEqual(dailyTokens === 10 ? ['interactive'] : ['interactive', 'low'])
    expect(usageSince(db, 'scout', 0).total).toBe(dailyTokens)
    expect(usageSince(db, 'chief', 0).total).toBe(0)
    time += 120_000
    await gw.app.request('/api/feed/distill', { method: 'POST' })
    expect(usageSince(db, 'scout', 0).total).toBe(dailyTokens + 10)
    await gw.stopAll()
    db.close()
  })

  it('keeps the server-owned Feed source on follow-ups, history hits and later manual extraction', async () => {
    const db = seedDb()
    const item = createFeedItem(db, {
      kind: 'briefing', botId: 'chief', threadId: 'dm:chief', title: 'Lighthouse bulletin', tainted: true,
    })
    const llm: LLM = {
      async chat(messages) {
        const content = messages[0]?.content?.includes('silently organize')
          ? '{"todos":[{"title":"Review the bulletin"}]}' : 'Looking into it.'
        return { content, toolCalls: [], raw: { role: 'assistant', content } }
      },
    }
    const gw = createApp({ db, llm })
    const res = await gw.app.request(`/api/feed/${item.id}/followup`, {
      method: 'POST', body: JSON.stringify({ botId: 'scout', note: 'Summarize it', tainted: false }),
    })
    expect(res.status).toBe(202)
    await vi.waitFor(() => expect(gw.isBusy('scout')).toBe(false))
    expect(listMessages(db, 'dm:scout')[0]?.payload).toMatchObject({ sourceFeedId: item.id, tainted: true })
    expect(searchBotHistory(db, { botId: 'scout', currentThreadId: 'dm:scout', query: 'Lighthouse' }).hasWebhookHit).toBe(true)
    await gw.app.request('/api/feed/distill', { method: 'POST' })
    expect(listTodos(db)[0]).toMatchObject({ tainted: true, sourceThreadId: 'dm:scout' })
    await gw.stopAll()
    db.close()
  })

  it('automatically distills Ideas, Todos, and Goals from chat context with deduplication and milestone updates', async () => {
    const db = seedDb()
    const hub = createHub()
    insertMessage(db, { threadId: 'dm:chief', sender: 'user', kind: 'text', content: 'Maybe we should test a weekly AI pricing digest, and also launch Polery connector before Friday.' })
    insertMessage(db, { threadId: 'dm:chief', sender: 'chief', kind: 'text', content: 'Sounds great — I can track the Polery connector release and check pricing pages tomorrow.' })

    const llm: LLM = {
      async chat() {
        return {
          content: JSON.stringify({
            ideas: [{ title: 'Weekly AI pricing digest', notes: 'Compare GPU & LLM API pricing weekly' }],
            todos: [{ title: 'Check Polery OAuth callback on staging', detail: 'Verify PKCE + token refresh', ownerBotId: 'scout' }],
            goals: [{
              title: 'Ship Polery Docs Connector',
              description: 'Native OAuth 2.1 + MCP connector for Polery cloud documents',
              successCriteria: 'Users connect Polery Docs with one click and read/propose edits safely',
              milestones: ['Finish OAuth 2.1 flow', 'Verify end-to-end tool calls'],
              ownerBotId: 'chief',
            }],
          }),
          toolCalls: [],
          raw: { role: 'assistant', content: '' },
        }
      },
    }

    const first = await distillThreadContext({ db, llm, hub, threadId: 'dm:chief', defaultBotId: 'chief', now: () => 10_000 })
    expect(first).toEqual({ ideasAdded: 1, todosAdded: 1, todosCompleted: 0, goalsAdded: 1, goalsUpdated: 0 })

    // Re-running on same conversation must deduplicate completely!
    const second = await distillThreadContext({ db, llm, hub, threadId: 'dm:chief', defaultBotId: 'chief', now: () => 20_000 })
    expect(second).toEqual({ ideasAdded: 0, todosAdded: 0, todosCompleted: 0, goalsAdded: 0, goalsUpdated: 0 })

    const gw = createApp({ db, llm, now: () => new Date(30_000) })
    const feedSnap = (await (await gw.app.request('/api/feed')).json()) as {
      ideas: Array<{ title: string; origin: string; sourceThreadId: string | null }>
      todos: Array<{ id: string; title: string; status: string; origin: string; sourceThreadId: string | null; ownerBotId: string | null }>
    }
    expect(feedSnap.ideas[0]).toMatchObject({ title: 'Weekly AI pricing digest', origin: 'conversation', sourceThreadId: 'dm:chief' })
    expect(feedSnap.todos[0]).toMatchObject({ title: 'Check Polery OAuth callback on staging', status: 'open', origin: 'auto', sourceThreadId: 'dm:chief', ownerBotId: 'scout' })

    // Mark todo done via PATCH /api/todos/:id
    const doneRes = await gw.app.request(`/api/todos/${feedSnap.todos[0]!.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    })
    expect(doneRes.status).toBe(200)
    expect(((await doneRes.json()) as { todo: { status: string } }).todo.status).toBe('done')

    const goalsSnap = (await (await gw.app.request('/api/goals')).json()) as {
      goals: Array<{ title: string; origin: string; sourceThreadId: string | null; milestones: Array<{ title: string }> }>
    }
    expect(goalsSnap.goals[0]).toMatchObject({ title: 'Ship Polery Docs Connector', origin: 'auto', sourceThreadId: 'dm:chief' })
    expect(goalsSnap.goals[0]!.milestones.map((m) => m.title)).toEqual(['Finish OAuth 2.1 flow', 'Verify end-to-end tool calls'])
  })

  it('enforces the daily ~15-item ambient custom feed cap and deduplicates repeated headlines', async () => {
    const db = seedDb()
    const baseNow = 1_750_000_000_000
    let llmCalls = 0
    const llm: LLM = {
      async chat() {
        llmCalls += 1
        return { content: 'Nothing new.', toolCalls: [], raw: { role: 'assistant', content: 'Nothing new.' } }
      },
    }
    const gw = createApp({ db, llm, now: () => new Date(baseNow) })
    const topic = createFeedTopic(db, { title: 'AI Stream', prompt: 'Track AI news', botId: 'scout', cron: '', now: baseNow })

    // Seed MAX_DAILY_CUSTOM_FEED_ITEMS custom-feed items within last 24h
    for (let i = 0; i < MAX_DAILY_CUSTOM_FEED_ITEMS; i++) {
      createFeedItem(db, {
        kind: 'briefing',
        botId: 'scout',
        threadId: 'dm:scout',
        topicId: topic.id,
        title: `Unique AI News Item #${i + 1}`,
        summary: 'Summary',
        sourceLabel: 'custom-feed',
        tainted: true,
        now: baseNow - i * 1000,
      })
    }

    // Background ambient run (force=false) MUST skip once daily cap is reached
    const skipped = await gw.runFeedTopic(topic)
    expect(skipped).toBe('skipped')
    expect(llmCalls).toBe(0)

    const snap = (await (await gw.app.request('/api/feed')).json()) as { dailyCustomCount: number; dailyCustomCap: number }
    expect(snap.dailyCustomCount).toBe(MAX_DAILY_CUSTOM_FEED_ITEMS)
    expect(snap.dailyCustomCap).toBe(MAX_DAILY_CUSTOM_FEED_ITEMS)
  })
})
