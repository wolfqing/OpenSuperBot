import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { deferredView } from './DeferredView'

it('loads on demand, retries a failed import in place, and caches only success', async () => {
  const view = ({ title }: { title: string }) => <h1>{title}</h1>
  const load = vi.fn<() => Promise<{ Panel: typeof view }>>()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue({ Panel: view })
  const Panel = deferredView('Panel', load)
  expect(load).not.toHaveBeenCalled()
  const { rerender } = render(<><input defaultValue="draft" /><Panel title="Inbox" /></>)
  expect(screen.getByRole('status')).toBeInTheDocument()
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByRole('heading')).toHaveTextContent('Inbox')
  expect(screen.getByRole('textbox')).toHaveValue('draft')
  rerender(<></>)
  rerender(<Panel title="Notes" />)
  expect(screen.getByRole('heading')).toHaveTextContent('Notes')
  expect(load).toHaveBeenCalledTimes(2)
})

it('closes a pending dialog with Escape without reopening on a late response', async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const Dialog = deferredView('Dialog', async () => {
    await pending
    return { Dialog: () => <div>Loaded dialog</div> }
  })
  const close = vi.fn()
  const { unmount } = render(<Dialog onClose={close} />)
  expect(screen.getByRole('dialog')).toBeVisible()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
  unmount()
  await act(async () => { finish() })
  expect(screen.queryByText('Loaded dialog')).not.toBeInTheDocument()
})
