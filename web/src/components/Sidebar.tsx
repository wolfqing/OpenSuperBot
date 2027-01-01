import type {
  ActivityPayload, ApprovalPayload, ApprovalResolvedPayload, AttachmentPayload, BackgroundTaskPayload, BotRefPayload, BotStatus, Conversation, DispatchPlanPayload, GoalUpdatedPayload, LoginPayload,
  MemoryPayload, QuestionPayload, QuietDigestPayload, ReportPayload, ResolvedTheme, RoutinePayload, RuleProposalPayload, ScreenshotPayload, SpaceUpdatedPayload, WebhookPayload,
} from '../types'
import { useT, type MessageKey, type T } from '../i18n'
import { isNotice, noticeText } from '../i18n/describe'
import { BotAvatar, conversationSeed } from './BotAvatar'
import { useEscape } from './ConfirmDialog'
import {
  BookOpenIcon, CalendarIcon, CheckSquareIcon, CpuSparkleIcon, HelpCircleIcon, InboxIcon, KeyIcon,
  LayoutGridIcon, LightbulbIcon, MoonIcon, NewspaperIcon, PlugIcon, PlusIcon, SearchIcon, SettingsIcon, SunIcon,
} from './Icons'

export type PrimaryNavKey = 'today' | 'briefings' | 'ideas' | 'goals' | 'spaces'

/**
 * 单聊就是那位同事的状态。群只说「有人在干活」：等你、卡住、刚干完说的是某一位同事，
 * 该在它自己那一行出现，挂在群上会让人点进群里找一件不在群里的事。
 */
export function conversationState(c: Conversation, statuses: Record<string, BotStatus>): BotStatus {
  if (c.kind === 'dm') return statuses[c.members[0] ?? ''] ?? 'idle'
  return c.members.some((id) => statuses[id] === 'thinking') ? 'thinking' : 'idle'
}

const STATE_TEXT: Partial<Record<BotStatus, MessageKey>> = {
  thinking: 'sidebar.state.thinking', waiting: 'sidebar.state.waiting', blocked: 'sidebar.state.blocked', done: 'sidebar.state.done',
}

function sidebarTime(ts: number | undefined, locale: string | undefined, now = new Date()): string | null {
  // 测试里的假时间戳（1、3、9…）不是真实钟点，不标时间
  if (!ts || ts < 86_400_000) return null
  const at = new Date(ts)
  if (at.toDateString() === now.toDateString()) {
    return at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  return at.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
}

function preview(c: Conversation, t: T): string {
  const m = c.last_message
  if (!m) return t(c.kind === 'group' ? 'sidebar.empty.group' : 'sidebar.empty.dm')
  switch (m.kind) {
    case 'screenshot': {
      const caption = (m.payload as ScreenshotPayload | null)?.caption
      return `📷 ${caption || t('sidebar.preview.screenshot')}`
    }
    case 'approval_request': {
      const p = m.payload as ApprovalPayload | null
      return p?.rule
        ? `✓ ${t('sidebar.preview.byRule', { action: p.action })}`
        : `⏸ ${t('sidebar.preview.needsYou', { action: p?.action ?? t('sidebar.preview.anAction') })}`
    }
    case 'question': {
      const p = m.payload as QuestionPayload | null
      return p?.status === 'open' ? `❓ ${p.question}` : `✓ ${p?.answer?.join(', ') ?? p?.question ?? t('sidebar.preview.answered')}`
    }
    case 'approval_resolved': {
      const p = m.payload as ApprovalResolvedPayload | null
      return `${p?.decision === 'approve' ? '✓' : '✕'} ${p?.action ?? t('sidebar.preview.decided')}`
    }
    case 'memory_updated': {
      const p = m.payload as MemoryPayload | null
      if (!p?.rule) return `🧠 ${t('sidebar.preview.memoryUpdated')}`
      return `🧠 ${p.removed ? t('sidebar.preview.forgot', { rule: p.rule }) : p.rule}`
    }
    case 'goal_updated': {
      const p = m.payload as GoalUpdatedPayload | null
      return `🎯 ${p?.goalTitle || p?.summary || t('sidebar.preview.goalUpdated')}`
    }
    case 'space_updated': {
      const p = m.payload as SpaceUpdatedPayload | null
      return `📊 ${p?.spaceTitle || p?.summary || t('sidebar.preview.spaceUpdated')}`
    }
    case 'attachment':
      return `📎 ${(m.payload as AttachmentPayload | null)?.name ?? t('sidebar.preview.file')}`
    case 'routine_created':
      return `🕐 ${(m.payload as RoutinePayload | null)?.name ?? t('sidebar.preview.routineCreated')}`
    case 'bot_ref':
      return `↪ ${t('sidebar.preview.from', { name: (m.payload as BotRefPayload | null)?.fromName ?? t('sidebar.preview.aTeammate') })}`
    case 'webhook':
      return `⇣ ${t('sidebar.preview.webhook', { name: (m.payload as WebhookPayload | null)?.name ?? t('sidebar.preview.aRoutine') })}`
    case 'login_request':
      return `🔑 ${t('sidebar.preview.signIn', { site: (m.payload as LoginPayload | null)?.site ?? t('sidebar.preview.aSite') })}`
    case 'activity': {
      const steps = (m.payload as ActivityPayload | null)?.steps ?? []
      const last = steps[steps.length - 1]
      return last ? `⚙ ${last.tool} ${last.summary}` : `⚙ ${t('sidebar.preview.working')}`
    }
    case 'report': {
      const payload = m.payload as ReportPayload | null
      const first = payload?.lines[0]
      return payload?.closing ?? (first ? `✓ ${first.system} → ${first.result}` : t('sidebar.preview.reportFiled'))
    }
    case 'rule_proposal': {
      const p = m.payload as RuleProposalPayload | null
      return `💡 ${p?.rule || t('sidebar.preview.ruleProposal')}`
    }
    case 'quiet_digest': {
      const p = m.payload as QuietDigestPayload | null
      const count = p?.itemCount ?? p?.items?.length ?? 0
      return `🌅 ${count === 1 ? t('sidebar.preview.quietDigestOne') : t('sidebar.preview.quietDigestMany', { count })}`
    }
    case 'background_task': {
      const p = m.payload as BackgroundTaskPayload | null
      return `⚡ ${p?.title ? t('sidebar.preview.backgroundTask', { title: p.title }) : t('bgTask.label')}`
    }
    case 'dispatch_plan': {
      const p = m.payload as DispatchPlanPayload | null
      return `🔀 ${p?.title ? t('sidebar.preview.dispatchPlan', { title: p.title }) : t('dispatch.label')}`
    }
    default:
      if (m.kind === 'text' && isNotice(m.payload)) {
        const n = m.payload
        return n.notice === 'paused' && n.lead ? n.lead : noticeText(t, n)
      }
      return m.content
  }
}

export function Sidebar({
  conversations,
  selectedId,
  drawerThreadId,
  statuses,
  onSelect,
  onNewBot,
  onFeed,
  feedSelected,
  activeNav,
  onSelectNav,
  feedPending,
  feedUnread,
  ideasCount,
  goalsCount,
  spacesCount,
  hasSpaces,
  onSearch,
  onModels,
  onConnectors,
  connectorsAttention,
  onVault,
  onWiki,
  onSettings,
  onHelp,
  resolvedTheme,
  onToggleTheme,
  open,
  onClose,
}: {
  conversations: Conversation[]
  selectedId: string | null
  /** 三栏模式下右侧伴随抽屉当前正在对话的 threadId，用于给出温和激活提示 */
  drawerThreadId?: string | null
  statuses: Record<string, BotStatus>
  onSelect: (id: string) => void
  onNewBot: () => void
  /** 打开顶部「今日（Today）」工作台（向后兼容旧签名） */
  onFeed?: () => void
  feedSelected?: boolean
  /** 5 项一级导航激活项与切换回调（今日 / 动态 / 灵感 / 待办与目标 / 空间） */
  activeNav?: PrimaryNavKey | null
  onSelectNav?: (nav: PrimaryNavKey) => void
  feedPending?: number
  feedUnread?: number
  ideasCount?: number
  goalsCount?: number
  spacesCount?: number
  hasSpaces?: boolean
  /** ⌘K 快捷搜索触发器 */
  onSearch?: () => void
  /** 打开「AI 模型」；老网关没有这块就不传，按钮也不出现 */
  onModels?: () => void
  /** 打开「连接器」；老网关没有这块就不传，按钮也不出现 */
  onConnectors?: () => void
  /** 有连接器账号过期或异常需处理 */
  connectorsAttention?: boolean
  /** 打开「凭证库」；老网关没有这块就不传，按钮也不出现 */
  onVault?: () => void
  /** 打开「团队知识库」 */
  onWiki?: () => void
  /** 打开设置页；老网关没有设置路由就不传 */
  onSettings?: () => void
  /** 帮助 / 重新打开上手向导 */
  onHelp?: () => void
  /** 当前生效的主题（深色 / 浅色）与快捷切换回调 */
  resolvedTheme?: ResolvedTheme
  onToggleTheme?: () => void
  /** 窄窗口下侧栏抽屉是否展开 */
  open?: boolean
  onClose?: () => void
}) {
  const t = useT()
  useEscape(open ? onClose : undefined)
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'
  const stateText = (state: BotStatus) => { const key = STATE_TEXT[state]; return key ? t(key) : undefined }
  const now = new Date()
  const dms = conversations.filter((c) => c.kind === 'dm')
  const groups = conversations.filter((c) => c.kind === 'group')

  const renderRow = (c: Conversation) => {
    const state = conversationState(c, statuses)
    // 有角标（待批、待答）就已经在说「等你」了；没有角标的等待（比如请你登录）才单独标一句
    const note = state === 'blocked' || state === 'done' || (state === 'waiting' && c.pending === 0)
      ? stateText(state)
      : undefined
    const stamp = sidebarTime(c.last_message?.created_at, t.locale, now)
    const isSelected = c.id === selectedId
    const isDrawerActive = !isSelected && c.id === drawerThreadId
    return (
      <button
        key={c.id}
        type="button"
        className={`sidebar-item${isSelected ? ' selected' : ''}${isDrawerActive ? ' drawer-active' : ''}`}
        onClick={() => { onSelect(c.id); onClose?.() }}
      >
        <BotAvatar seed={conversationSeed(c)} emoji={c.emoji} size="lg" state={state} title={stateText(state)} />
        <span className="sidebar-text">
          <span className="sidebar-head">
            <span className="sidebar-name">
              <span className="sidebar-name-label">{c.title}{state === 'thinking' ? ' …' : ''}</span>
              {note ? <span className={`sidebar-state ${state}`}>{note}</span> : null}
            </span>
            {c.pending === 0 && stamp ? <span className="sidebar-time">{stamp}</span> : null}
          </span>
          <span className="sidebar-preview">{preview(c, t)}</span>
        </span>
        {c.pending > 0 ? (
          <span className="sidebar-badge" aria-label={t('sidebar.waitingOnYou', { count: c.pending })}>{c.pending}</span>
        ) : null}
      </button>
    )
  }

  const navItems: Array<{
    key: PrimaryNavKey
    label: string
    icon: typeof CalendarIcon
    pending?: number
    count?: number
    liveDot?: boolean
  }> = [
    { key: 'today', label: t('sidebar.nav.today'), icon: CalendarIcon, pending: feedPending },
    { key: 'briefings', label: t('sidebar.nav.feed'), icon: NewspaperIcon, count: feedUnread, liveDot: activeNav === 'briefings' || (feedUnread ?? 0) > 0 },
    { key: 'ideas', label: t('sidebar.nav.ideas'), icon: LightbulbIcon, count: ideasCount },
    { key: 'goals', label: t('sidebar.nav.goals'), icon: CheckSquareIcon, count: goalsCount },
    ...(hasSpaces ? [{ key: 'spaces' as const, label: t('sidebar.nav.spaces'), icon: LayoutGridIcon, count: spacesCount }] : []),
  ]

  const hasFooter = Boolean(onModels || onConnectors || onVault || onWiki || onSettings || onHelp)

  return (
    <>
      {open ? <div className="sidebar-scrim" onClick={onClose} aria-hidden="true" /> : null}
      <aside className={`sidebar${open ? ' open' : ''}`}>
        <div className="sidebar-title">
          <span className="sidebar-brand">
            <span>OpenSuperBot</span>
          </span>
          {onToggleTheme ? (
            <button
              type="button"
              className="sidebar-theme-btn"
              onClick={onToggleTheme}
              aria-label={t(resolvedTheme === 'light' ? 'sidebar.themeToDark' : 'sidebar.themeToLight')}
              title={t(resolvedTheme === 'light' ? 'sidebar.themeToDark' : 'sidebar.themeToLight')}
            >
              {resolvedTheme === 'light' ? <MoonIcon size={14} /> : <SunIcon size={14} />}
            </button>
          ) : null}
        </div>

        {onSearch ? (
          <div className="sidebar-search-wrap">
            <button
              type="button"
              className="sidebar-search-btn"
              onClick={() => { onClose?.(); onSearch() }}
              aria-label={t('sidebar.searchAria')}
              title={`${t('sidebar.searchAria')} (${shortcut})`}
            >
              <SearchIcon size={13} />
              <span className="sidebar-search-placeholder">{t('work.quick')}</span>
              <kbd className="sidebar-search-kbd">{shortcut}</kbd>
            </button>
          </div>
        ) : null}

        <div className="sidebar-list">
          {onSelectNav ? (
            <nav className="sidebar-nav" aria-label={t('cmdk.group.nav')}>
              {navItems.map((item) => {
                const Icon = item.icon
                const selected = activeNav === item.key
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`sidebar-nav-item${selected ? ' selected' : ''}`}
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => { onSelectNav(item.key); onClose?.() }}
                  >
                    <Icon size={15} />
                    <span className="sidebar-nav-label">{item.label}</span>
                    {item.liveDot ? <span className="sidebar-nav-live-dot" aria-hidden="true" /> : null}
                    {(item.pending ?? 0) > 0 ? (
                      <span className="sidebar-badge" aria-label={t('sidebar.waitingOnYou', { count: item.pending! })}>{item.pending}</span>
                    ) : (item.count ?? 0) > 0 ? (
                      <span
                        className="sidebar-unread-pill"
                        aria-label={item.key === 'briefings' ? t('sidebar.feedUnread', { count: item.count! }) : undefined}
                      >
                        {item.count}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </nav>
          ) : onFeed ? (
            <div className="sidebar-nav">
              <button
                type="button"
                className={`sidebar-nav-item${feedSelected ? ' selected' : ''}`}
                onClick={() => { onFeed(); onClose?.() }}
              >
                <InboxIcon size={15} />
                <span className="sidebar-nav-label">{t('sidebar.feed')}</span>
                {(feedPending ?? 0) > 0 ? (
                  <span className="sidebar-badge" aria-label={t('sidebar.waitingOnYou', { count: feedPending! })}>{feedPending}</span>
                ) : (feedUnread ?? 0) > 0 ? (
                  <span className="sidebar-unread-pill" aria-label={t('sidebar.feedUnread', { count: feedUnread! })}>{feedUnread}</span>
                ) : null}
              </button>
            </div>
          ) : null}
          <div className="sidebar-section">
            <div className="sidebar-section-head">
              <span className="sidebar-section-label">{t('sidebar.section.teammates')}</span>
              <button
                type="button"
                className="sidebar-new"
                onClick={() => { onClose?.(); onNewBot() }}
                aria-label={t('sidebar.hire')}
                title={t('sidebar.hire')}
              >
                <PlusIcon size={13} />
              </button>
            </div>
            {dms.map(renderRow)}
          </div>

          {groups.length > 0 ? (
            <div className="sidebar-section">
              <div className="sidebar-section-head">
                <span className="sidebar-section-label">{t('sidebar.section.rooms')}</span>
              </div>
              {groups.map(renderRow)}
            </div>
          ) : null}
        </div>

        {hasFooter ? (
          <div className="sidebar-footer sidebar-footer-dock">
            {onSettings ? (
              <button
                type="button"
                className="sidebar-foot-icon"
                onClick={() => { onClose?.(); onSettings() }}
                aria-label={t('sidebar.settings')}
                title={t('sidebar.settings')}
              >
                <SettingsIcon size={15} />
              </button>
            ) : null}
            {onConnectors ? (
              <button
                type="button"
                className="sidebar-foot-icon sidebar-connectors"
                onClick={() => { onClose?.(); onConnectors() }}
                aria-label={t(connectorsAttention ? 'sidebar.connectorsAttention' : 'sidebar.connectors')}
                title={t(connectorsAttention ? 'sidebar.connectorsAttention' : 'sidebar.connectors')}
              >
                <PlugIcon size={15} />
                {connectorsAttention ? <span className="sidebar-foot-dot" aria-hidden="true" /> : null}
              </button>
            ) : null}
            {onVault ? (
              <button
                type="button"
                className="sidebar-foot-icon sidebar-vault"
                onClick={() => { onClose?.(); onVault() }}
                aria-label={t('sidebar.vault')}
                title={t('sidebar.vault')}
              >
                <KeyIcon size={15} />
              </button>
            ) : null}
            {onWiki ? (
              <button
                type="button"
                className="sidebar-foot-icon sidebar-wiki"
                onClick={() => { onClose?.(); onWiki() }}
                aria-label={t('sidebar.wiki')}
                title={t('sidebar.wiki')}
              >
                <BookOpenIcon size={15} />
              </button>
            ) : null}
            {onModels ? (
              <button
                type="button"
                className="sidebar-foot-icon sidebar-models"
                onClick={() => { onClose?.(); onModels() }}
                aria-label={t('sidebar.models')}
                title={t('sidebar.models')}
              >
                <CpuSparkleIcon size={15} />
              </button>
            ) : null}
            {onHelp ? (
              <button
                type="button"
                className="sidebar-foot-icon"
                onClick={() => { onClose?.(); onHelp() }}
                aria-label={t('sidebar.help')}
                title={t('sidebar.help')}
              >
                <HelpCircleIcon size={15} />
              </button>
            ) : null}
          </div>
        ) : null}
      </aside>
    </>
  )
}
