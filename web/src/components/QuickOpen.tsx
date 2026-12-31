import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n'
import type { Conversation } from '../types'
import { useEscape } from './ConfirmDialog'
import type { TodayTab } from './FeedView'
import { ChevronRightIcon, SearchIcon, XIcon } from './Icons'
import type { WorkItem } from './TodayWorkspace'

export function QuickOpen({ rows, conversations, hasSpaces, onPick, onTab, onThread, onClose }: {
  rows: WorkItem[]
  conversations: Conversation[]
  hasSpaces: boolean
  onPick: (id: string) => void
  onTab: (tab: TodayTab) => void
  onThread: (id: string) => void
  onClose: () => void
}) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  useEscape(onClose)
  useEffect(() => {
    const prior = document.activeElement
    input.current?.focus()
    return () => { if (prior instanceof HTMLElement && prior.isConnected) prior.focus() }
  }, [])
  const tabs: TodayTab[] = ['overview', 'briefings', 'ideas', 'goals']
  if (hasSpaces) tabs.push('spaces')
  const work = rows.map((row) => ({
    id: row.id, name: row.title, hint: `${row.owner} · ${row.label}`, run: () => onPick(row.id), section: row.section,
  }))
  const words = query.trim().toLocaleLowerCase().split(/\s+/)
  const matches = [
    ...work.filter((w) => w.section === 'waiting' || w.section === 'review'),
    ...work.filter((w) => w.section === 'running'),
    ...conversations.map((c) => ({ id: c.id, name: c.title, hint: c.subtitle, run: () => onThread(c.id) })),
    ...tabs.map((tab) => ({
      id: tab, name: tab === 'overview' ? t('work.overview') : t(`feed.tab.${tab}`),
      hint: t('feed.title'), run: () => onTab(tab),
    })),
    ...work.filter((w) => w.section === 'delivered' || w.section === 'updates'),
  ].filter((entry) => words.every((word) => `${entry.name} ${entry.hint ?? ''} ${entry.id}`.toLocaleLowerCase().includes(word)))
  // Live activity can insert or reorder rows between an arrow key and Enter.
  const index = matches.length ? Math.max(0, matches.findIndex((entry) => entry.id === activeId)) : -1
  const currentId = matches[index]?.id ?? null
  useEffect(() => {
    setActiveId(currentId)
    document.getElementById(`quick-option-${index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [currentId, index])
  const choose = (i: number) => {
    const match = matches[i]
    if (!match) return
    onClose()
    match.run()
  }
  return (
    <div className="modal-scrim quick-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" className="quick-open" aria-label={t('work.quick')}
        onKeyDown={(e) => {
          if (e.key !== 'Tab') return
          e.preventDefault()
          if (e.target === input.current) close.current?.focus()
          else input.current?.focus()
        }}>
        <div className="quick-search">
          <SearchIcon size={17} />
          <input
            ref={input} role="combobox" aria-label={t('work.search')} placeholder={t('work.search')}
            aria-controls="quick-results" aria-expanded="true" aria-autocomplete="list"
            aria-activedescendant={index >= 0 ? `quick-option-${index}` : undefined}
            value={query} onChange={(e) => { setQuery(e.target.value); setActiveId(null) }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (!matches.length) return
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
                setActiveId(matches[next]!.id)
              }
              if (e.key === 'Enter') { e.preventDefault(); choose(index) }
            }}
          />
          <button type="button" ref={close} className="quick-close" onClick={onClose} aria-label={t('work.closeQuick')}>
            <kbd>Esc</kbd><XIcon size={16} />
          </button>
        </div>
        <div id="quick-results" role="listbox" aria-label={t('work.quick')}>
          {matches.map((entry, i) => (
            <button key={entry.id} type="button" id={`quick-option-${i}`} role="option" tabIndex={-1}
              aria-selected={index === i} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(i)}>
              <span>{entry.name}</span><small>{entry.hint}</small><ChevronRightIcon size={14} />
            </button>
          ))}
          {!matches.length ? <p>{t('work.noResults')}</p> : null}
        </div>
      </div>
    </div>
  )
}
