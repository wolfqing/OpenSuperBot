import { useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../i18n'
import type { Conversation, FeedSnapshot, GoalsSnapshot, SpacesSnapshot } from '../types'
import { useEscape } from './ConfirmDialog'
import {
  CalendarIcon,
  CheckSquareIcon,
  CpuSparkleIcon,
  LayoutGridIcon,
  LightbulbIcon,
  MicIcon,
  NewspaperIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
} from './Icons'
import type { PrimaryNavKey } from './Sidebar'

type PaletteItem = {
  id: string
  group: string
  label: string
  hint?: string
  icon: 'nav' | 'teammate' | 'feed' | 'space' | 'action'
  navKey?: PrimaryNavKey
  run: () => void
}

export function CommandPalette({
  conversations,
  feed,
  goals,
  spaces,
  onSelectNav,
  onSelectConversation,
  onSelectSpace,
  onNewTopic,
  onOpenMeetingNotes,
  onOpenSettings,
  onOpenModels,
  onToggleTheme,
  onClose,
}: {
  conversations: Conversation[]
  feed: FeedSnapshot | null
  goals: GoalsSnapshot | null
  spaces: SpacesSnapshot | null
  onSelectNav?: (nav: PrimaryNavKey) => void
  onSelectConversation: (threadId: string) => void
  onSelectSpace?: (spaceId: string) => void
  onNewTopic?: () => void
  onOpenMeetingNotes?: () => void
  onOpenSettings?: () => void
  onOpenModels?: () => void
  onToggleTheme?: () => void
  onClose: () => void
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const scrimDown = useRef(false)
  useEscape(onClose)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = []
    if (feed && onSelectNav) {
      items.push(
        { id: 'nav:today', group: t('cmdk.group.nav'), label: t('sidebar.nav.today'), icon: 'nav', navKey: 'today', run: () => onSelectNav('today') },
        { id: 'nav:briefings', group: t('cmdk.group.nav'), label: t('sidebar.nav.feed'), icon: 'nav', navKey: 'briefings', run: () => onSelectNav('briefings') },
        { id: 'nav:ideas', group: t('cmdk.group.nav'), label: t('sidebar.nav.ideas'), icon: 'nav', navKey: 'ideas', run: () => onSelectNav('ideas') },
        { id: 'nav:goals', group: t('cmdk.group.nav'), label: t('sidebar.nav.goals'), icon: 'nav', navKey: 'goals', run: () => onSelectNav('goals') },
      )
      if (spaces) {
        items.push({ id: 'nav:spaces', group: t('cmdk.group.nav'), label: t('sidebar.nav.spaces'), icon: 'space', navKey: 'spaces', run: () => onSelectNav('spaces') })
      }
    }

    for (const c of conversations) {
      items.push({
        id: `conv:${c.id}`,
        group: t('cmdk.group.teammates'),
        label: c.title,
        hint: c.subtitle || undefined,
        icon: 'teammate',
        run: () => onSelectConversation(c.id),
      })
    }

    if (feed) {
      for (const tp of (feed.topics ?? []).slice(0, 12)) {
        items.push({
          id: `topic:${tp.id}`,
          group: t('cmdk.group.feed'),
          label: tp.title,
          hint: tp.botName,
          icon: 'feed',
          run: () => onSelectNav?.('briefings'),
        })
      }
      for (const it of feed.items.slice(0, 20)) {
        items.push({
          id: `item:${it.id}`,
          group: t('cmdk.group.feed'),
          label: it.title,
          hint: it.botName,
          icon: 'feed',
          run: () => {
            if (onSelectNav) onSelectNav('briefings')
            else onSelectConversation(it.threadId)
          },
        })
      }
    }

    if (goals) {
      for (const g of goals.goals.slice(0, 12)) {
        items.push({
          id: `goal:${g.id}`,
          group: t('cmdk.group.workspace'),
          label: g.title,
          hint: g.status,
          icon: 'nav',
          navKey: 'goals',
          run: () => onSelectNav?.('goals'),
        })
      }
    }

    if (spaces) {
      for (const sp of spaces.spaces.slice(0, 12)) {
        items.push({
          id: `space:${sp.id}`,
          group: t('cmdk.group.workspace'),
          label: `${sp.icon ? `${sp.icon} ` : ''}${sp.title}`,
          hint: sp.description || undefined,
          icon: 'space',
          run: () => {
            onSelectSpace?.(sp.id)
            onSelectNav?.('spaces')
          },
        })
      }
    }

    if (onNewTopic) {
      items.push({ id: 'act:new-topic', group: t('cmdk.group.actions'), label: t('cmdk.action.newTopic'), icon: 'action', run: onNewTopic })
    }
    if (onOpenMeetingNotes) {
      items.push({ id: 'act:meeting-notes', group: t('cmdk.group.actions'), label: t('cmdk.action.meetingNotes'), icon: 'action', run: onOpenMeetingNotes })
    }
    if (onOpenModels) {
      items.push({ id: 'act:models', group: t('cmdk.group.actions'), label: t('sidebar.models'), icon: 'action', run: onOpenModels })
    }
    if (onOpenSettings) {
      items.push({ id: 'act:settings', group: t('cmdk.group.actions'), label: t('sidebar.settings'), icon: 'action', run: onOpenSettings })
    }
    if (onToggleTheme) {
      items.push({ id: 'act:theme', group: t('cmdk.group.actions'), label: t('cmdk.action.toggleTheme'), icon: 'action', run: onToggleTheme })
    }
    return items
  }, [conversations, feed, goals, spaces, onSelectNav, onSelectConversation, onSelectSpace, onNewTopic, onOpenMeetingNotes, onOpenModels, onOpenSettings, onToggleTheme, t])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allItems.slice(0, 14)
    return allItems.filter((item) =>
      item.label.toLowerCase().includes(q)
      || (item.hint && item.hint.toLowerCase().includes(q))
      || item.group.toLowerCase().includes(q),
    ).slice(0, 18)
  }, [allItems, query])

  const current = Math.min(active, Math.max(filtered.length - 1, 0))

  const choose = (item: PaletteItem) => {
    onClose()
    item.run()
  }

  const renderIcon = (item: PaletteItem) => {
    if (item.navKey === 'today') return <CalendarIcon size={14} />
    if (item.navKey === 'briefings' || item.icon === 'feed') return <NewspaperIcon size={14} />
    if (item.navKey === 'ideas') return <LightbulbIcon size={14} />
    if (item.navKey === 'goals') return <CheckSquareIcon size={14} />
    if (item.navKey === 'spaces' || item.icon === 'space') return <LayoutGridIcon size={14} />
    if (item.id === 'act:new-topic') return <PlusIcon size={14} />
    if (item.id === 'act:meeting-notes') return <MicIcon size={14} />
    if (item.id === 'act:models') return <CpuSparkleIcon size={14} />
    if (item.id === 'act:settings') return <SettingsIcon size={14} />
    if (item.id === 'act:theme') return <SunIcon size={14} />
    return <SearchIcon size={13} />
  }

  return (
    <div
      className="modal-scrim cmdk-scrim"
      onMouseDown={(e) => { scrimDown.current = e.target === e.currentTarget }}
      onClick={(e) => { if (e.target === e.currentTarget && scrimDown.current) onClose(); scrimDown.current = false }}
    >
      <div className="cmdk-dialog" role="dialog" aria-modal="true" aria-label={t('sidebar.searchAria')} onClick={(e) => e.stopPropagation()}>
        <div className="cmdk-input-row">
          <SearchIcon size={15} className="cmdk-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0) }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                if (filtered.length) setActive((i) => (i + 1) % filtered.length)
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                if (filtered.length) setActive((i) => (i - 1 + filtered.length) % filtered.length)
              } else if (e.key === 'Enter' && filtered[current]) {
                e.preventDefault()
                choose(filtered[current])
              }
            }}
            placeholder={t('cmdk.placeholder')}
          />
          <kbd className="cmdk-esc">Esc</kbd>
        </div>

        <div className="cmdk-list" role="listbox" aria-label={t('sidebar.searchAria')}>
          {filtered.length === 0 ? (
            <div className="cmdk-empty">{t('cmdk.empty')}</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = idx === 0 || filtered[idx - 1]?.group !== item.group
              return (
                <div key={item.id}>
                  {showGroup ? <div className="cmdk-group">{item.group}</div> : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === current}
                    className={`cmdk-item${idx === current ? ' active' : ''}`}
                    onMouseEnter={() => setActive(idx)}
                    onClick={() => choose(item)}
                  >
                    <span className="cmdk-item-icon">{renderIcon(item)}</span>
                    <span className="cmdk-item-label">{item.label}</span>
                    {item.hint ? <span className="cmdk-item-hint">{item.hint}</span> : null}
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
