import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { QuickOpen } from './QuickOpen'
import type { WorkItem } from './TodayWorkspace'

function activity(botId: string): WorkItem {
  return {
    kind: 'activity', id: `active:${botId}`, section: 'running', title: botId,
    owner: botId, label: 'Thinking', botId, threadId: `dm:${botId}`, at: 0,
  }
}

const props = () => ({
  conversations: [], hasSpaces: false, onPick: vi.fn(), onTab: vi.fn(), onThread: vi.fn(), onClose: vi.fn(),
})

it('keeps the chosen result when live work is inserted above it', () => {
  const actions = props()
  const rows = [activity('chief'), activity('scout')]
  const { rerender } = render(<QuickOpen rows={rows} {...actions} />)
  const search = screen.getByRole('combobox')
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  rerender(<QuickOpen rows={[activity('writer'), ...rows]} {...actions} />)
  expect(screen.getByRole('option', { selected: true })).toHaveTextContent('scout')
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(actions.onPick).toHaveBeenCalledWith('active:scout')
})

it('offers a focusable close action even with no matches', () => {
  const actions = props()
  render(<QuickOpen rows={[]} {...actions} />)
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'qzxq' } })
  expect(search).not.toHaveAttribute('aria-activedescendant')
  fireEvent.keyDown(search, { key: 'Tab' })
  const close = screen.getByRole('button', { name: 'Close quick open' })
  expect(close).toHaveFocus()
  fireEvent.click(close)
  expect(actions.onClose).toHaveBeenCalledOnce()
  expect(actions.onPick).not.toHaveBeenCalled()
})
