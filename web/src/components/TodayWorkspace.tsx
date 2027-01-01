import { useEffect, useRef, type ReactNode } from 'react'
import { useT, type T } from '../i18n'
import type { BotStatus, FeedItem, FeedSnapshot, NeedsYouItem, WorkCard } from '../types'
import { BackgroundTaskChip, BG_STATUS_KEY } from './BackgroundTaskChip'
import { BotAvatar } from './BotAvatar'
import type { Roster } from './ConnectorsDialog'
import { DispatchPlanChip, PLAN_STATUS_KEY } from './DispatchPlanChip'
import { ChevronRightIcon, ExternalLinkIcon, InboxIcon, MonitorIcon, XIcon } from './Icons'
import { ReportChip } from './ReportChip'

const sections = ['waiting', 'review', 'running', 'delivered', 'updates'] as const
type Section = typeof sections[number]
export type WorkItem = {
  id: string
  section: Section
  title: string
  label: string
  owner: string
  botId: string
  threadId: string
  at: number
} & (
  | { kind: 'need'; need: NeedsYouItem }
  | { kind: 'card'; card: WorkCard }
  | { kind: 'update'; item: FeedItem }
  | { kind: 'activity' }
)

export function workItems(feed: FeedSnapshot, roster: Roster, statuses: Record<string, BotStatus>, t: T) {
  const rows: WorkItem[] = feed.needsYou.map((need) => ({
    id: need.id, kind: 'need', need, section: 'waiting',
    title: need.kind === 'approval' ? need.payload.action : need.kind === 'question' ? need.payload.question : need.payload.site,
    label: t(`work.${need.kind}`), owner: need.botName, botId: need.botId, threadId: need.threadId, at: need.createdAt,
  }))
  const running = new Set<string>()
  for (const card of feed.work ?? []) {
    const { status, title, createdAt, finishedAt } = card.payload
    if (status === 'cancelled') continue
    const section = status === 'completed' ? 'delivered' : status === 'running' || status === 'queued' ? 'running' : 'review'
    if (card.kind === 'dispatch_plan') {
      for (const step of card.payload.steps) if (step.status === 'running') running.add(step.botId)
    }
    rows.push({
      id: `card:${card.messageId}`, kind: 'card', card, section, title,
      label: card.kind === 'dispatch_plan' ? t(PLAN_STATUS_KEY[card.payload.status]) : t(BG_STATUS_KEY[card.payload.status]),
      owner: roster[card.botId]?.name ?? card.botId, botId: card.botId, threadId: card.threadId, at: finishedAt ?? createdAt,
    })
  }
  for (const [botId, status] of Object.entries(statuses)) {
    if (status !== 'thinking' || running.has(botId) || !roster[botId]) continue
    rows.push({
      kind: 'activity', id: `active:${botId}`, section: 'running', title: t('work.active', { name: roster[botId].name }),
      label: t('sidebar.state.thinking'), owner: roster[botId].name, botId, threadId: `dm:${botId}`, at: 0,
    })
  }
  for (const item of feed.items) {
    if (item.status === 'archived') continue
    rows.push({
      id: item.id, kind: 'update', item, section: 'updates', title: item.title, label: t(`feed.kind.${item.kind}`),
      owner: item.botName, botId: item.botId, threadId: item.threadId, at: item.createdAt,
    })
  }
  return rows.sort((a, b) => sections.indexOf(a.section) - sections.indexOf(b.section) || b.at - a.at)
}

export type WorkspaceControls = {
  rows: WorkItem[]
  selectedId: string | null
  select: (id: string | null) => void
  onStart: (planId: string) => Promise<void>
  onCancelPlan: (planId: string) => Promise<void>
  onSteer: (taskId: string, note: string) => Promise<void>
  onCancelTask: (taskId: string) => Promise<void>
}

export function TodayWorkspace({
  controls, roster, todoPreview, onOpenThread, onOpenComputer, renderNeed, renderFollowup, onBrowse, formatTime,
}: {
  controls: WorkspaceControls
  todoPreview: ReactNode
  roster: Roster
  onOpenThread: (threadId: string) => void
  onOpenComputer: (botId: string) => void
  renderNeed: (need: NeedsYouItem) => ReactNode
  renderFollowup: (item: FeedItem) => ReactNode
  onBrowse: () => void
  formatTime: (ts: number) => string
}) {
  const t = useT()
  const { rows, selectedId, select } = controls
  const selected = rows.find((r) => r.id === selectedId)
  const current = selected ?? rows[0]
  const detail = useRef<HTMLElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selectedId) return
    if (!selected) {
      select(null)
      return
    }
    list.current?.querySelector('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' })
    if (list.current && getComputedStyle(list.current).display === 'none') detail.current?.focus()
  }, [selectedId, selected?.id, select])
  const close = () => {
    const button = list.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')
    select(null)
    requestAnimationFrame(() => button?.focus())
  }
  if (!current) {
    if (todoPreview) return <div className="feed-body">{todoPreview}</div>
    const first = roster.chief ? 'chief' : Object.keys(roster)[0]
    return (
      <div className="work-empty">
        <InboxIcon size={30} />
        <h2>{t('work.clear')}</h2>
        <p>{t('work.clearHint')}</p>
        <div className="work-actions">
          {first ? <button className="vault-small-btn primary" onClick={() => onOpenThread(`dm:${first}`)}>{t('work.ask', { name: roster[first]!.name })}</button> : null}
          <button className="vault-small-btn" onClick={onBrowse}>{t('feed.tab.briefings')}</button>
        </div>
      </div>
    )
  }
  const card = current.kind === 'card' ? current.card : null
  const item = current.kind === 'update' ? current.item : null
  const related = card?.kind === 'dispatch_plan' ? rows.filter((r) =>
    r.kind === 'need' && card.payload.steps.some((s) => r.need.kind === 'approval'
      ? s.waitingApprovalId === r.need.approvalId : r.need.kind === 'question' && s.waitingQuestionId === r.need.messageId)
  ) : []
  return (
    <div className={`work-layout${selected ? ' has-selection' : ''}`}>
      <div className="work-list" ref={list}>
        {sections.map((section) => {
          const group = rows.filter((r) => r.section === section)
          if (!group.length && section !== 'waiting') return null
          return (
            <section key={section} data-section={section} aria-label={t(`work.${section}`)}>
              <h2><span className="work-dot" />{t(`work.${section}`)}<span>{group.length}</span></h2>
              {!group.length ? <p className="work-clear">{t('feed.needsYouEmpty')}</p> : null}
              {group.map((row) => (
                <button key={row.id} type="button" className="work-row" aria-pressed={row.id === current.id} onClick={() => select(row.id)}>
                  <BotAvatar seed={row.botId} emoji={roster[row.botId]?.emoji ?? '🤖'} size="sm" />
                  <span className="work-row-copy">
                    <span className="work-row-meta"><span>{row.owner}</span><span>{row.label}</span><time>{formatTime(row.at)}</time></span>
                    <strong>{row.title}</strong>
                  </span>
                  <ChevronRightIcon size={14} />
                </button>
              ))}
            </section>
          )
        })}
        {todoPreview}
      </div>
      <aside className="work-detail" ref={detail} key={current.id} tabIndex={-1} aria-label={t('work.details')}
        onFocusCapture={() => { if (!selected) select(current.id) }}
        onKeyDown={(e) => { if (e.key === 'Escape' && selected) close() }}>
        <div className="work-detail-header">
          <button type="button" className="work-back" aria-label={t('work.back')} onClick={close}><XIcon size={16} /></button>
          <BotAvatar seed={current.botId} emoji={roster[current.botId]?.emoji ?? '🤖'} size="sm" />
          <div><strong>{current.owner}</strong><span>{current.label} {formatTime(current.at)}</span></div>
          {current.kind !== 'need' || current.need.kind !== 'login' ? (
            <button className="vault-small-btn" title={t('thread.openComputer')} aria-label={t('thread.openComputer')} onClick={() => onOpenComputer(current.botId)}>
              <MonitorIcon size={14} />
            </button>
          ) : null}
          <button className="vault-small-btn" onClick={() => onOpenThread(current.threadId)}>
            {current.kind === 'activity' ? t('work.messagePrivately', { name: current.owner }) : t('feed.openThread')}
          </button>
        </div>
        {current.kind === 'need' ? renderNeed(current.need) : null}
        {current.kind === 'activity' ? <h2>{current.title}</h2> : null}
        {card?.kind === 'background_task' ? <BackgroundTaskChip payload={card.payload} onSteer={controls.onSteer} onCancel={controls.onCancelTask} /> : null}
        {card?.kind === 'dispatch_plan' ? (
          <>
            <DispatchPlanChip payload={card.payload} roster={roster} onStart={controls.onStart} onCancel={controls.onCancelPlan} />
            {related.map((row) => <button key={row.id} className="work-related" onClick={() => select(row.id)}>{row.label} · {row.title}<ChevronRightIcon size={14} /></button>)}
          </>
        ) : null}
        {item ? (
          <article className="work-report">
            {item.tainted ? <span className="feed-tainted-badge">{t('feed.tainted')}</span> : null}
            <h2>{item.title}</h2>
            {item.body.report ? <ReportChip payload={item.body.report} /> : <p className="feed-card-summary">{item.summary}</p>}
            {item.body.sources?.length ? <div className="feed-sources" aria-label={t('feed.sources')}>
              {item.body.sources.filter((s) => /^https?:\/\//i.test(s.url)).map((s) => (
                <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" className="feed-source-link"><ExternalLinkIcon size={11} />{s.title}</a>
              ))}
            </div> : null}
            {item.body.suggestedAction ? <p><strong>{t('feed.suggestedAction')}</strong> · {item.body.suggestedAction}</p> : null}
            {renderFollowup(item)}
          </article>
        ) : null}
      </aside>
    </div>
  )
}
