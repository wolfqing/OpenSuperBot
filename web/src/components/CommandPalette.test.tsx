import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { FeedItem } from '../types'
import { CommandPalette } from './CommandPalette'
import type { WorkItem } from './TodayWorkspace'

function activity(botId: string): WorkItem {
  return {
    kind: 'activity', id: `active:${botId}`, section: 'running', title: botId,
    owner: botId, label: 'Thinking', botId, threadId: `dm:${botId}`, at: 0,
  }
}

const props = () => ({
  rows: [], conversations: [], feed: null, goals: null, spaces: null,
  onPickWork: vi.fn(), onSelectConversation: vi.fn(), onSelectNav: vi.fn(),
  onSelectSpace: vi.fn(), onNewTopic: vi.fn(), onClose: vi.fn(),
})

it('prioritizes waiting work and keeps the chosen ID when live work moves it down', () => {
  const actions = props()
  const rows: WorkItem[] = [activity('chief'), { ...activity('scout'), section: 'waiting', label: 'Approval' }]
  const { rerender } = render(<CommandPalette {...actions} rows={rows} />)
  const search = screen.getByRole('combobox')
  expect(search).toHaveFocus()
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('scout')
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  rerender(<CommandPalette {...actions} rows={[activity('writer'), ...rows]} />)
  const selected = screen.getByRole('option', { selected: true })
  expect(selected).toHaveTextContent('chief')
  expect(search).toHaveAttribute('aria-activedescendant', selected.id)
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
  expect(actions.onPickWork).not.toHaveBeenCalled()
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(actions.onPickWork).toHaveBeenCalledWith('active:chief')
  expect(actions.onClose).toHaveBeenCalledOnce()
})

it('keeps the first matching result stable while typing and wraps arrow keys', () => {
  const actions = props()
  const rows = [activity('chief'), activity('scout')]
  const { rerender } = render(<CommandPalette {...actions} rows={rows} />)
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'thinking' } })
  rerender(<CommandPalette {...actions} rows={[activity('writer'), ...rows]} />)
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('chief')
  fireEvent.keyDown(search, { key: 'ArrowUp' })
  fireEvent.keyDown(search, { key: 'ArrowUp' })
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('scout')
})

it('shows each feed update once and opens its exact work item by owner and title', () => {
  const actions = props()
  const item: FeedItem = {
    id: 'feed:7', kind: 'briefing', title: 'Supply report', summary: '', botId: 'scout', botName: 'Scout',
    botEmoji: '', threadId: 'dm:scout', sourceMessageId: null, body: {}, tags: [], tainted: true,
    sourceLabel: '', status: 'unread', createdAt: 0, updatedAt: 0,
  }
  render(<CommandPalette {...actions}
    feed={{ needsYou: [], items: [item], ideas: [], unreadCount: 1 }}
    rows={[{
      kind: 'update', item, id: item.id, title: item.title, owner: item.botName, section: 'updates',
      label: 'Briefing', at: 0, threadId: item.threadId, botId: item.botId,
    }]}
  />)
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'scout supply' } })
  expect(screen.getAllByRole('option')).toHaveLength(1)
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(actions.onPickWork).toHaveBeenCalledWith(item.id)
  expect(actions.onSelectNav).not.toHaveBeenCalled()
})

it('keeps subscriptions, goals, spaces and quick actions searchable alongside live work', () => {
  const actions = props()
  render(<CommandPalette {...actions} rows={[activity('chief')]}
    feed={{ needsYou: [], items: [], ideas: [], unreadCount: 0, topics: [{
      id: 't', title: 'Releases', botName: 'Scout', botId: 'scout', botEmoji: '', prompt: '', cron: '', human: '',
      running: false, enabled: true, lastRunAt: null, lastError: '', createdAt: 0, updatedAt: 0,
    }] }}
    goals={{ activeCount: 1, unlinkedRoutines: [], goals: [{
      id: 'g', title: 'Expansion', description: '', successCriteria: '', status: 'active', ownerBotId: 'chief',
      memberBotIds: [], targetDate: null, sourceIdeaId: null, createdAt: 0, updatedAt: 0, milestones: [],
      totalMilestones: 0, doneMilestones: 0, recentUpdates: [], routines: [], recentActions: [],
    }] }}
    spaces={{ templates: [], spaces: [{
      id: 's', slug: 'harbor', title: 'Harbor', description: '', icon: '', kind: 'declarative', goalId: null,
      goalTitle: null, schema: { blocks: [] }, items: [], grants: [], createdAt: 0, updatedAt: 0,
    }] }}
  />)
  const search = screen.getByRole('combobox')
  for (const value of ['releases', 'expansion', 'harbor', 'create feed subscription']) {
    fireEvent.change(search, { target: { value } })
    fireEvent.keyDown(search, { key: 'Enter' })
  }
  expect(actions.onSelectNav.mock.calls).toEqual([['briefings'], ['goals'], ['spaces']])
  expect(actions.onSelectSpace).toHaveBeenCalledWith('s')
  expect(actions.onNewTopic).toHaveBeenCalledOnce()
  expect(actions.onPickWork).not.toHaveBeenCalled()
})

it('keeps close reachable without results and restores focus on dismissal', () => {
  const actions = props()
  const opener = render(<button type="button">Open</button>).getByText('Open')
  opener.focus()
  const { unmount } = render(<CommandPalette {...actions} />)
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'qzxq' } })
  expect(search).not.toHaveAttribute('aria-activedescendant')
  fireEvent.keyDown(search, { key: 'Tab' })
  const close = screen.getByRole('button', { name: 'Close quick open' })
  expect(close).toHaveFocus()
  fireEvent.click(close)
  expect(actions.onClose).toHaveBeenCalledOnce()
  expect(actions.onPickWork).not.toHaveBeenCalled()
  unmount()
  expect(opener).toHaveFocus()
})
