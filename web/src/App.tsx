import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ApiError, SignedOut, answerQuestion, cancelBackgroundTask, cancelDispatchPlan, cancelWorkflowRecording, checkSession, connectEvents, createBot, deleteWorkflow, discardWorkflowDraft, fetchBackgroundTasks, fetchBots, fetchComputer, fetchConnections, fetchConnectors, fetchConversations, fetchDesktopAxApps, fetchWorkflowTraces,
  fetchChannels, fetchFeed, fetchGoals, fetchMcpServers, fetchMessages, fetchProviders, fetchSetup, fetchSpaces, fetchUiPrefs, fetchVault, forgetMemoryRule, removeUpload, resolveApproval, resolveRuleProposal, revokeRule, saveSettings, sendMessage, setBotChannels, setBotConnectors, setBotMcpServers, setBotSpaceRole, setBotVaultItems,
  runWorkflow, saveWorkflowDraft, setComputerShell, setComputerWindow, startDispatchPlan, startWorkflowRecording, steerBackgroundTask, stopThread, stopWorkflowRecording, stopWorkflowRun, updateComputerDesktopAx, updateRoutine, updateWorkflowDraft, uploadFile,
  withChannelAccess,
} from './api'
import { BotModelChip, BotModelPicker, botModel, botSeesImages } from './components/BotModelPicker'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmDialog, useEscape } from './components/ConfirmDialog'
import { deferredView } from './components/DeferredView'
import { DemoBanner } from './components/DemoBanner'
import { FeedView, type TodayTab } from './components/FeedView'
import { BookOpenIcon, PanelRightIcon, SidebarIcon, XIcon } from './components/Icons'
import { ModelsDialog } from './components/ModelsDialog'
import { NewBotForm } from './components/NewBotForm'
import { SetupWizard, type LanguageSetting } from './components/SetupWizard'
import { Sidebar, type PrimaryNavKey } from './components/Sidebar'
import { Thread, type ThreadDrafts, type ThreadPrefill } from './components/Thread'
import { workItems } from './components/TodayWorkspace'
import { desktopApi } from './desktop'
import { I18nProvider, browserLanguages, pickLang, useT, type Lang } from './i18n'
import { errorText } from './i18n/describe'
import { applyHello, applyStatus, clearDone } from './presence'
import { applyTheme, hasStoredTheme, readStoredTheme, resolveTheme, systemTheme, writeStoredTheme } from './theme'
import { createThreadCache } from './thread-cache'
import type {
  ApprovalEditInput, BackgroundTaskPayload, BackgroundTaskView, BotStatus, BrowserStatus, ChannelsSnapshot, ComputerInfo, ConnectionsState, ConnectorsSnapshot, Conversation, DispatchPlanPayload, DispatchPlanView, FeedItem, FeedSnapshot, GoalsSnapshot, McpServersSnapshot, Message, ProviderPreset, ResolvedTheme, RoutineAction, RuleDuration, RuleProposalPayload, SetupInfo, SpaceRole, SpacesSnapshot, ThemeSetting, VaultSnapshot, WorkflowTrace, WorkCard,
} from './types'

const ConnectorsDialog = deferredView('ConnectorsDialog', async () => {
  const { ConnectorsDialog } = await import('./components/ConnectorsDialog')
  return { ConnectorsDialog }
})
const ComputerPanel = deferredView('ComputerPanel', () => import('./components/ComputerPanel'))
const MeetingNotesDialog = deferredView('MeetingNotesDialog', () => import('./components/MeetingNotesDialog'))
const SettingsDialog = deferredView('SettingsDialog', () => import('./components/SettingsDialog'))
const TeamCharterDialog = deferredView('TeamCharterDialog', () => import('./components/TeamCharterDialog'))
const VaultDialog = deferredView('VaultDialog', () => import('./components/VaultDialog'))
const WikiDialog = deferredView('WikiDialog', () => import('./components/WikiDialog'))

const EMPTY_CONNECTORS: ConnectorsSnapshot = {
  key: { set: false, masked: '', source: 'none', locked: false },
  catalog: [],
  accounts: [],
  botGrants: {},
}

const isActiveBgTask = (task: BackgroundTaskView): boolean =>
  task.status === 'queued' || task.status === 'running'

// Keep all actionable items and the same recent-result window as the gateway.
function mergeWork(cards: WorkCard[] = [], updates: WorkCard[]): WorkCard[] {
  const byId = new Map(cards.map((card) => [card.messageId, card]))
  for (const card of updates) byId.set(card.messageId, card)
  const open: WorkCard[] = []
  const recent: WorkCard[] = []
  for (const card of byId.values()) {
    const { status } = card.payload
    if (status === 'completed' || status === 'failed') recent.push(card)
    else if (status !== 'cancelled') open.push(card)
  }
  recent.sort((a, b) => (b.payload.finishedAt ?? 0) - (a.payload.finishedAt ?? 0) || b.messageId - a.messageId)
  return [...open, ...recent.slice(0, 12)]
}

function upsertBackgroundTaskList(list: BackgroundTaskView[] | undefined, task: BackgroundTaskView): BackgroundTaskView[] {
  const next = (list ?? []).filter((item) => item.id !== task.id)
  next.push(task)
  next.sort((a, b) => {
    const aActive = isActiveBgTask(a) ? 0 : 1
    const bActive = isActiveBgTask(b) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return b.createdAt - a.createdAt
  })
  return next.slice(0, 20)
}

function overlayLiveBackgroundTasks(
  fetched: BackgroundTaskView[],
  live: ReadonlyMap<string, BackgroundTaskView>,
): BackgroundTaskView[] {
  if (live.size === 0) return fetched
  let merged = fetched
  for (const task of live.values()) {
    merged = upsertBackgroundTaskList(merged, task)
  }
  return merged
}

function bgTaskViewToPayload(task: BackgroundTaskView): BackgroundTaskPayload {
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    stepCount: task.stepCount,
    lastStep: task.lastStep,
    steps: task.steps,
    ...(task.summary ? { summary: task.summary } : {}),
    ...(task.error ? { error: task.error } : {}),
    usesBrowser: task.usesBrowser,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
  }
}

function planToPayload(plan: DispatchPlanView): DispatchPlanPayload {
  return {
    planId: plan.id,
    threadId: plan.threadId,
    createdBy: plan.createdBy,
    title: plan.title,
    status: plan.status,
    sourceTainted: plan.sourceTainted,
    error: plan.error,
    steps: plan.steps,
    createdAt: plan.createdAt,
    startedAt: plan.startedAt,
    finishedAt: plan.finishedAt,
  }
}

/** 网关锁着：告诉人去哪拿登录链接，而不是一片空白。 */
function SignIn() {
  const t = useT()
  return (
    <main className="signin">
      <div className="signin-card">
        <div className="signin-title">{t('signin.title')}</div>
        <p>{withCode(t('signin.body'), 'link', `${location.origin}/auth?token=…`)}</p>
        <p className="signin-hint">{withCode(t('signin.hint'), 'path', 'gateway/data/auth-token')}</p>
      </div>
    </main>
  )
}

/** 句子里有一段要排成代码：按占位切开，代码段放进 <code>，语序由译文决定 */
function withCode(text: string, name: string, code: string) {
  const [before, after = ''] = text.split(`{${name}}`)
  return <>{before}<code>{code}</code>{after}</>
}

/**
 * 语言 = 设置里存的 → 否则跟浏览器。先按浏览器出一版（不等网络），设置拿回来再换；
 * 锁着的网关拿不到设置，登录页就按浏览器的语言。
 */
export default function App() {
  /** 设置里存的语言（空 = 跟系统）和主题（默认深色，支持浅色/跟随系统） */
  const [setting, setSetting] = useState<LanguageSetting>('')
  const [themeSetting, setThemeSetting] = useState<ThemeSetting>(readStoredTheme)
  const [sysTheme, setSysTheme] = useState<ResolvedTheme>(systemTheme)
  const lang: Lang = useMemo(() => pickLang(setting, browserLanguages()), [setting])
  const resolvedTheme: ResolvedTheme = useMemo(() => resolveTheme(themeSetting, sysTheme), [themeSetting, sysTheme])

  const changeTheme = useCallback((next: ThemeSetting) => {
    setThemeSetting(next)
    writeStoredTheme(next)
  }, [])

  useEffect(() => {
    let live = true
    void fetchUiPrefs().then(({ language, theme, themeSaved }) => {
      if (!live) return
      if (language === '' || language === 'en' || language === 'zh-CN') setSetting(language)
      if (theme && (themeSaved || !hasStoredTheme())) {
        setThemeSetting(theme)
        writeStoredTheme(theme)
      }
    })
    return () => { live = false }
  }, [])
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = () => setSysTheme(media.matches ? 'light' : 'dark')
    onChange()
    media.addEventListener?.('change', onChange)
    return () => media.removeEventListener?.('change', onChange)
  }, [])
  useEffect(() => {
    const api = desktopApi()
    if (!api) return
    void Promise.resolve(api.info()).then((d) => {
      if (d?.platform === 'darwin') document.documentElement.dataset.desktop = 'darwin'
    }).catch(() => {})
  }, [])
  useLayoutEffect(() => { applyTheme(resolvedTheme) }, [resolvedTheme])
  useEffect(() => { document.documentElement.lang = lang }, [lang])
  return (
    <I18nProvider lang={lang}>
      <Workspace language={setting} onLanguage={setSetting} theme={themeSetting} resolvedTheme={resolvedTheme} onTheme={changeTheme} />
    </I18nProvider>
  )
}

function Workspace({
  language,
  onLanguage,
  theme,
  resolvedTheme,
  onTheme,
}: {
  language: LanguageSetting
  onLanguage: (next: LanguageSetting) => void
  theme: ThemeSetting
  resolvedTheme: ResolvedTheme
  onTheme: (next: ThemeSetting) => void
}) {
  const t = useT()
  const [signedOut, setSignedOut] = useState<boolean | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [roster, setRoster] = useState<Record<string, { name: string; emoji: string }>>({})
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [statuses, setStatuses] = useState<Record<string, BotStatus>>({})
  const [bgTasksByBot, setBgTasksByBot] = useState<Record<string, BackgroundTaskView[]>>({})
  /** 电脑面板开给谁；info 为 null 表示那台电脑还在醒 */
  const [panel, setPanel] = useState<{ botId: string; info: ComputerInfo | null } | null>(null)
  const [hiring, setHiring] = useState(false)
  const [hireError, setHireError] = useState<string | undefined>()
  /** 模型连接和每位同事的选择；老网关没有这块就一直是 null */
  const [llms, setLlms] = useState<ConnectionsState | null>(null)
  const [providers, setProviders] = useState<ProviderPreset[]>([])
  /** 外部应用连接器快照；老网关没有这块就一直是 null */
  const [connectors, setConnectors] = useState<ConnectorsSnapshot | null>(null)
  /** MCP 服务快照；老网关没有这块就一直是 null */
  const [mcpServers, setMcpServers] = useState<McpServersSnapshot | null>(null)
  /** 本机通讯渠道快照；老网关没有这块就一直是 null */
  const [channels, setChannels] = useState<ChannelsSnapshot | null>(null)
  const [channelQrUpdates, setChannelQrUpdates] = useState<Record<string, number>>({})
  /** 凭证库快照；老网关没有这块就一直是 null */
  const [vault, setVault] = useState<VaultSnapshot | null>(null)
  /** 今日动态与灵感箱快照；老网关没有这块就一直是 null */
  const [feed, setFeed] = useState<FeedSnapshot | null>(null)
  /** 长期目标与里程碑快照；作为「今日」顶栏二级标签展示 */
  const [goals, setGoals] = useState<GoalsSnapshot | null>(null)
  /** 声明式空间快照；作为「今日」顶栏第四个二级标签展示 */
  const [spaces, setSpaces] = useState<SpacesSnapshot | null>(null)
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null)
  const [activeView, setActiveView] = useState<'thread' | 'feed'>('feed')
  const [todayTab, setTodayTab] = useState<TodayTab>('today')
  const [workId, setWorkId] = useState<string | null>(null)
  const drafts = useRef<ThreadDrafts>({ saved: new Map() })
  const viewingFeed = activeView === 'feed' && Boolean(feed)
  const rows = useMemo(() => feed ? workItems(feed, roster, statuses, t) : [], [feed, roster, statuses, t])
  /** 开着的是哪个窗口：「AI 模型」总表、「连接器」总表、「凭证库」、「团队知识库」，或给某位同事选模型 */
  const [modelsOpen, setModelsOpen] = useState(false)
  const [connectorsOpen, setConnectorsOpen] = useState(false)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [wikiOpen, setWikiOpen] = useState(false)
  const [wikiInitialPageId, setWikiInitialPageId] = useState<string | null>(null)
  const [meetingNotesOpen, setMeetingNotesOpen] = useState(false)
  const [wikiRefreshTick, setWikiRefreshTick] = useState(0)
  const [quietDigestTick, setQuietDigestTick] = useState(0)
  const [profileTick, setProfileTick] = useState(0)
  const [profileUpdatedAt, setProfileUpdatedAt] = useState<number | null | undefined>(undefined)
  const [charterOpen, setCharterOpen] = useState(false)
  const [teamCharterTick, setTeamCharterTick] = useState(0)
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  /** 首次启动向导：网关说要（needsSetup）才出；走完之前一直开着，哪怕中途已经存好了 key */
  const [setup, setSetup] = useState<SetupInfo | null>(null)
  const [wizard, setWizard] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [setupBrowser, setSetupBrowser] = useState<BrowserStatus | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => {
    if (window.matchMedia?.('(max-width: 1120px)').matches) return false
    const defaultOpen = Boolean(window.location.hash && window.location.hash !== '#today')
    try {
      const saved = window.localStorage.getItem('osb_drawer_open')
      return saved === null ? defaultOpen : saved === 'true'
    } catch { return defaultOpen }
  })
  const [prefillDraft, setPrefillDraft] = useState<ThreadPrefill | null>(null)
  const [cmdkOpen, setCmdkOpen] = useState(false)
  const [topicFormTrigger, setTopicFormTrigger] = useState(0)
  const [confirmDialog, setConfirmDialog] = useState<{ message: string; confirmLabel: string; run: () => void } | null>(null)
  const manualViewRef = useRef(
    typeof window !== 'undefined' && (
      window.location.hash.startsWith('#thread=')
      || window.location.hash.startsWith('#space=')
      || ['#today', '#feed', '#ideas', '#goals', '#tracking', '#spaces'].includes(window.location.hash)
    ),
  )
  useEscape(hiring ? () => setHiring(false) : undefined)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.altKey || e.shiftKey || e.defaultPrevented) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (document.querySelector('[role="dialog"]:not(.cmdk-dialog), [role="alertdialog"]')) return
        e.preventDefault()
        setSidebarOpen(false)
        setCmdkOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // #thread=<id>、#today、#feed、#ideas、#goals、#spaces、#space=<id>：打开对应对话或工作台主视图
  useEffect(() => {
    const apply = () => {
      if (window.location.hash === '#today') {
        manualViewRef.current = true
        setActiveView('feed')
        setTodayTab('today')
        return
      }
      if (window.location.hash === '#feed') {
        manualViewRef.current = true
        setActiveView('feed')
        setTodayTab('briefings')
        setWorkId(null)
        return
      }
      if (window.location.hash === '#ideas') {
        manualViewRef.current = true
        setActiveView('feed')
        setTodayTab('ideas')
        return
      }
      if (window.location.hash === '#goals' || window.location.hash === '#tracking') {
        manualViewRef.current = true
        setActiveView('feed')
        setTodayTab('goals')
        return
      }
      if (window.location.hash === '#spaces') {
        manualViewRef.current = true
        setActiveView('feed')
        setTodayTab('spaces')
        return
      }
      const sp = /^#space=(.+)$/.exec(window.location.hash)
      if (sp) {
        try {
          manualViewRef.current = true
          setSelectedSpaceId(decodeURIComponent(sp[1]!))
          setActiveView('feed')
          setTodayTab('spaces')
        } catch { /* 坏掉的百分号编码不炸页面 */ }
        return
      }
      const m = /^#thread=(.+)$/.exec(window.location.hash)
      if (!m) return
      try {
        manualViewRef.current = true
        setSelectedId(decodeURIComponent(m[1]!))
        setActiveView('thread')
      } catch { /* 坏掉的百分号编码不炸页面 */ }
    }
    apply()
    window.addEventListener('hashchange', apply)
    return () => window.removeEventListener('hashchange', apply)
  }, [])

  const selected = useMemo(
    // 选中的对话不存在（链接点名了一条删掉的对话、同事被移走）：显示第一条，别停在空白页。
    // 在这里算而不是事后改 selectedId：链接变化和列表刷新谁先谁后、被不被合并成一次渲染，结果都一样
    () => conversations.find((c) => c.id === selectedId) ?? conversations[0] ?? null,
    [conversations, selectedId],
  )
  const threadVisible = !viewingFeed || drawerOpen
  const threadId = threadVisible ? selected?.id ?? null : null
  const threadIdRef = useRef<string | null>(null)
  threadIdRef.current = threadId
  const selectedDmBotId = threadVisible && selected?.kind === 'dm' ? (selected.members[0] ?? null) : null
  const selectedDmBotIdRef = useRef<string | null>(null)
  selectedDmBotIdRef.current = selectedDmBotId
  // 正看着的单聊里有谁：他们干完了你自己看得见，不用再标「done」；点开单聊的那一刻把已有的「done」消掉（打开群聊不清个人单聊的 done）
  const watchingRef = useRef<string[]>([])
  /** 这一轮忙碌里真往线程说过话的同事：只有它们收工时才标「done」 */
  const postedRef = useRef(new Set<string>())
  const watchedDm = selectedDmBotId ?? ''
  useEffect(() => {
    const ids = watchedDm ? watchedDm.split(',') : []
    watchingRef.current = ids
    if (ids.length) setStatuses((s) => clearDone(s, ids))
  }, [watchedDm])
  // 面板此刻属于谁，同步记在 ref 里：拉起电脑要十几秒，结果回来时人可能早换了线程或关了面板
  const panelFor = useRef<string | null>(null)
  const showPanel = useCallback((next: { botId: string; info: ComputerInfo | null } | null) => {
    panelFor.current = next?.botId ?? null
    setPanel(next)
  }, [])
  // 面板属于某一位同事、团队章程属于某个群聊：换了线程就收起
  useEffect(() => {
    if (panelFor.current !== selectedDmBotId) showPanel(null)
    setCharterOpen(false)
  }, [selected?.id, selectedDmBotId, showPanel])

  /** 拉消息期间经 WS 到达的更新先记下来，拉回来后叠在快照上；重叠拉取按序号只认最新那次，绝不让慢快照抹掉刚收到的实时消息 */
  const liveDuringFetch = useRef(new Map<number, Message>())
  const livePlansDuringFetchRef = useRef(new Map<string, Map<string, DispatchPlanView>>())
  const inFlightFetches = useRef(0)
  const msgFetchSeq = useRef(0)
  const threadCacheRef = useRef(createThreadCache(10))
  const statusesRef = useRef<Record<string, BotStatus>>({})
  statusesRef.current = statuses
  const isThreadPinned = useCallback((id: string) => {
    if (id === threadIdRef.current) return true
    if (id.startsWith('dm:')) return statusesRef.current[id.slice(3)] === 'thinking'
    return false
  }, [])
  const loadMessages = useCallback(async (thread: string) => {
    const seq = ++msgFetchSeq.current
    inFlightFetches.current += 1
    try {
      const fetched = await fetchMessages(thread)
      if (seq !== msgFetchSeq.current || threadIdRef.current !== thread) return
      const liveInThread = new Map<number, Message>()
      for (const [id, m] of liveDuringFetch.current) {
        if (m.thread_id === thread) liveInThread.set(id, m)
      }
      const livePlans = new Map(livePlansDuringFetchRef.current.get(thread) ?? [])
      setMessages((prev) => {
        const merged = fetched.map((m) => liveInThread.get(m.id) ?? m)
        const known = new Set(merged.map((m) => m.id))
        const maxFetchedId = fetched.reduce((mx, m) => Math.max(mx, m.id), 0)
        for (const m of liveInThread.values()) {
          if (!known.has(m.id)) {
            merged.push(m)
            known.add(m.id)
          }
        }
        for (const m of prev) {
          if (m.thread_id === thread && !known.has(m.id) && m.id > maxFetchedId) {
            merged.push(m)
            known.add(m.id)
          }
        }
        const overlaid = livePlans.size === 0
          ? merged
          : merged.map((m) => {
              const payload = m.kind === 'dispatch_plan' ? (m.payload as DispatchPlanPayload | null) : null
              for (const plan of livePlans.values()) {
                const matchesId = plan.messageId !== null && m.id === plan.messageId
                const matchesPlan = m.kind === 'dispatch_plan' && payload?.planId === plan.id
                if (matchesId || matchesPlan) {
                  return { ...m, payload: planToPayload(plan) }
                }
              }
              return m
            })
        const sorted = overlaid.sort((a, b) => a.id - b.id)
        threadCacheRef.current.set(thread, sorted, isThreadPinned)
        return sorted
      })
    } finally {
      inFlightFetches.current -= 1
      if (inFlightFetches.current <= 0) {
        inFlightFetches.current = 0
        liveDuringFetch.current.clear()
        livePlansDuringFetchRef.current.clear()
      }
    }
  }, [isThreadPinned])

  const guard = useCallback((err: unknown) => {
    if (err instanceof SignedOut) setSignedOut(true)
    else console.error(err)
  }, [])

  const conversationsRef = useRef<Conversation[]>([])
  conversationsRef.current = conversations
  const hasUserPickedThreadRef = useRef(
    typeof window !== 'undefined' && window.location.hash.startsWith('#thread='),
  )
  const refreshConversations = useCallback(async () => {
    const cs = await fetchConversations()
    conversationsRef.current = cs
    setConversations(cs)
    setSelectedId((id) => id ?? cs[0]?.id ?? null)
  }, [])

  const loadRoster = useCallback(async () => {
    const bs = await fetchBots()
    // 群里要按 id 显示说话人，所以单独拉一份名册
    setRoster(Object.fromEntries(bs.map((b) => [b.id, { name: b.name, emoji: b.emoji }])))
  }, [])

  /** 模型连接是锦上添花：拿不到（老网关、网络抖）不影响别的，界面上那一块不显示就是了 */
  const loadLlms = useCallback(async () => {
    try {
      const [state, presets] = await Promise.all([fetchConnections(), fetchProviders()])
      setLlms(state)
      setProviders(presets)
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  /** 外部应用连接器快照；老网关没有这个路由就返回 null，界面上不显示这一块 */
  const loadConnectors = useCallback(async () => {
    try {
      setConnectors(await fetchConnectors())
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  /** MCP 服务快照；老网关没有这个路由就返回 null，界面上不显示这一块 */
  const loadMcpServers = useCallback(async () => {
    try {
      setMcpServers(await fetchMcpServers())
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  // 撤销授权后，不能让较早的请求把旧权限显示回来。
  const channelSeq = useRef(0)
  const applyChannels = useCallback((next: ChannelsSnapshot) => {
    ++channelSeq.current
    setChannels(next)
  }, [])
  const loadChannels = useCallback(async () => {
    const seq = ++channelSeq.current
    try {
      const next = await fetchChannels()
      if (channelSeq.current === seq) setChannels(next)
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  /** 凭证库快照；老网关没有这个路由就返回 null，界面上不显示这一块 */
  const loadVault = useCallback(async () => {
    try {
      setVault(await fetchVault())
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  /** 今日动态与灵感箱快照；老网关没有这个路由就返回 null */
  const feedSeq = useRef(0)
  const liveWork = useRef<Map<number, WorkCard> | null>(null)
  const applyWork = useCallback((card: WorkCard) => {
    liveWork.current?.set(card.messageId, card)
    setFeed((prev) => prev ? { ...prev, work: mergeWork(prev.work, [card]) } : null)
  }, [])
  const applyFeedChange = useCallback((next: FeedSnapshot) => {
    // 动态操作的响应可能晚于实时事件。任务与待处理项由事件和 loadFeed 维护。
    setFeed((current) => current ? { ...next, needsYou: current.needsYou, work: current.work ?? [] } : next)
  }, [])
  const loadFeed = useCallback(async () => {
    const seq = ++feedSeq.current
    const updates = new Map<number, WorkCard>()
    liveWork.current = updates
    try {
      const snap = await fetchFeed()
      if (seq !== feedSeq.current) return
      setFeed(snap && updates.size ? { ...snap, work: mergeWork(snap.work, [...updates.values()]) } : snap)
      if (snap && !manualViewRef.current && !window.location.hash.startsWith('#thread=')) {
        setActiveView('feed')
        if (!hasUserPickedThreadRef.current) {
          const chief = conversationsRef.current.find((c) => c.id === 'dm:chief')
          if (chief) setSelectedId(chief.id)
        }
      }
    } catch (err) {
      if (err instanceof SignedOut) throw err
    } finally {
      if (liveWork.current === updates) liveWork.current = null
    }
  }, [])

  /** 长期目标与里程碑快照；老网关没有这个路由就返回 null */
  const loadGoals = useCallback(async () => {
    try {
      setGoals(await fetchGoals())
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  const spacesFetchSeqRef = useRef(0)
  const applySpacesSnapshot = useCallback((snapshot: SpacesSnapshot | null) => {
    spacesFetchSeqRef.current += 1
    setSpaces(snapshot)
  }, [])

  /** 声明式空间快照；老网关没有这个路由就返回 null */
  const loadSpaces = useCallback(async () => {
    const seq = ++spacesFetchSeqRef.current
    try {
      const snapshot = await fetchSpaces()
      if (seq === spacesFetchSeqRef.current) setSpaces(snapshot)
    } catch (err) {
      if (err instanceof SignedOut) throw err
    }
  }, [])

  /** 拉取后台任务或电脑面板期间经 WS/200 到达的更新先记下来，回来后叠在快照上；重叠拉取按序号只认最新一次 */
  const bgFetchSeqRef = useRef(new Map<string, number>())
  const panelFetchSeqRef = useRef(new Map<string, number>())
  const bgInFlightRef = useRef(new Map<string, number>())
  const liveBgDuringFetchRef = useRef(new Map<string, Map<string, BackgroundTaskView>>())

  /** 某位同事的后台任务列表；老网关没有这个路由时静默忽略 */
  const loadBackgroundTasks = useCallback(async (botId: string) => {
    const seq = (bgFetchSeqRef.current.get(botId) ?? 0) + 1
    bgFetchSeqRef.current.set(botId, seq)
    bgInFlightRef.current.set(botId, (bgInFlightRef.current.get(botId) ?? 0) + 1)
    try {
      const res = await fetchBackgroundTasks(botId)
      if (bgFetchSeqRef.current.get(botId) !== seq) return
      const liveSnapshot = new Map(liveBgDuringFetchRef.current.get(botId) ?? [])
      const merged = overlayLiveBackgroundTasks(res.tasks, liveSnapshot)
      setBgTasksByBot((prev) => ({ ...prev, [botId]: merged }))
      if (panelFor.current === botId) {
        setPanel((curr) => (
          curr && curr.botId === botId && curr.info
            ? { ...curr, info: { ...curr.info, backgroundTasks: merged } }
            : curr
        ))
      }
    } catch (err) {
      if (err instanceof SignedOut) setSignedOut(true)
    } finally {
      const remaining = (bgInFlightRef.current.get(botId) ?? 1) - 1
      if (remaining <= 0) {
        bgInFlightRef.current.delete(botId)
        liveBgDuringFetchRef.current.delete(botId)
      } else {
        bgInFlightRef.current.set(botId, remaining)
      }
    }
  }, [])

  const applyBackgroundTaskUpdate = useCallback((
    botId: string,
    task: BackgroundTaskView,
    opts?: { patchMessage?: boolean },
  ) => {
    if (task.messageId != null) applyWork({
      kind: 'background_task', botId, messageId: task.messageId, threadId: task.threadId, payload: bgTaskViewToPayload(task),
    })
    if ((bgInFlightRef.current.get(botId) ?? 0) > 0) {
      let botLive = liveBgDuringFetchRef.current.get(botId)
      if (!botLive) {
        botLive = new Map<string, BackgroundTaskView>()
        liveBgDuringFetchRef.current.set(botId, botLive)
      }
      botLive.set(task.id, task)
    }
    setBgTasksByBot((prev) => ({
      ...prev,
      [botId]: upsertBackgroundTaskList(prev[botId], task),
    }))
    if (panelFor.current === botId) {
      setPanel((curr) => (
        curr && curr.botId === botId && curr.info
          ? { ...curr, info: { ...curr.info, backgroundTasks: upsertBackgroundTaskList(curr.info.backgroundTasks, task) } }
          : curr
      ))
    }
    if (opts?.patchMessage) {
      const nextPayload = bgTaskViewToPayload(task)
      setMessages((ms) => {
        let changed = false
        const next = ms.map((m) => {
          if (m.kind !== 'background_task') return m
          const payload = m.payload as BackgroundTaskPayload | null
          const matchesId = task.messageId !== null && m.id === task.messageId
          const matchesTask = payload?.taskId === task.id
          if (!matchesId && !matchesTask) return m
          changed = true
          const updated: Message = { ...m, payload: nextPayload }
          if (inFlightFetches.current > 0) liveDuringFetch.current.set(updated.id, updated)
          return updated
        })
        return changed ? next : ms
      })
    }
  }, [applyWork])

  const applyDispatchPlanUpdate = useCallback((threadId: string, plan: DispatchPlanView) => {
    if (inFlightFetches.current > 0) {
      let threadPlans = livePlansDuringFetchRef.current.get(threadId)
      if (!threadPlans) {
        threadPlans = new Map<string, DispatchPlanView>()
        livePlansDuringFetchRef.current.set(threadId, threadPlans)
      }
      threadPlans.set(plan.id, plan)
    }
    const nextPayload = planToPayload(plan)
    if (plan.messageId != null) applyWork({
      kind: 'dispatch_plan', botId: plan.createdBy, messageId: plan.messageId, threadId, payload: nextPayload,
    })
    setMessages((ms) => {
      let changed = false
      const next = ms.map((m) => {
        if (m.kind !== 'dispatch_plan' || m.thread_id !== threadId) return m
        const payload = m.payload as DispatchPlanPayload | null
        const matchesId = plan.messageId !== null && m.id === plan.messageId
        const matchesPlan = payload?.planId === plan.id
        if (!matchesId && !matchesPlan) return m
        changed = true
        return { ...m, payload: nextPayload }
      })
      return changed ? next : ms
    })
  }, [applyWork])

  /** 首次加载和每次重连都走这里：断线期间错过的消息、审批数、名册一次补齐。 */
  const resync = useCallback(async () => {
    try {
      // 重连后清空后台线程的旧缓存，避免切回时看到断线期间漏掉消息的过期快照
      threadCacheRef.current.clear(threadIdRef.current ?? undefined)
      const current = threadIdRef.current
      const currentBot = selectedDmBotIdRef.current
      await Promise.all([refreshConversations(), loadRoster(), loadLlms(), loadConnectors(), loadMcpServers(), loadChannels(), loadVault(), loadFeed(), loadGoals(), loadSpaces(),
        current && loadMessages(current), currentBot && loadBackgroundTasks(currentBot)])
    } catch (err) {
      guard(err)
    }
  }, [guard, loadBackgroundTasks, loadChannels, loadConnectors, loadFeed, loadGoals, loadLlms, loadMcpServers, loadMessages, loadRoster, loadSpaces, loadVault, refreshConversations])

  useEffect(() => {
    checkSession()
      .then((ok) => {
        setSignedOut(!ok)
        if (!ok) return
        // 拿不到（老网关、网关出错）就不出向导：向导是锦上添花，不能把界面挡住
        void fetchSetup().then((s) => {
          setSetup(s)
          if (s?.needsSetup) setWizard(true)
        }).catch(() => {})
      })
      .catch(() => setSignedOut(false)) // 网关没起来：先显示空界面，WS 重连上以后会补拉
  }, [])

  useEffect(() => {
    if (!threadId) return
    const cached = threadCacheRef.current.get(threadId)
    setMessages(cached ?? [])
    loadMessages(threadId).catch(guard)
  }, [threadId, guard, loadMessages])

  useEffect(() => {
    if (signedOut !== false || !selectedDmBotId) return
    void loadBackgroundTasks(selectedDmBotId)
  }, [signedOut, selectedDmBotId, loadBackgroundTasks])

  const signOut = useCallback(() => setSignedOut(true), [])

  /** 拉一次面板数据；只在面板还开给同一位同事、且未被更新的请求顶掉时才放进去 */
  const loadPanel = useCallback(async (botId: string) => {
    const seq = (panelFetchSeqRef.current.get(botId) ?? 0) + 1
    panelFetchSeqRef.current.set(botId, seq)
    bgInFlightRef.current.set(botId, (bgInFlightRef.current.get(botId) ?? 0) + 1)
    try {
      const [info, savedWorkflows] = await Promise.all([fetchComputer(botId), fetchWorkflowTraces(botId)])
      if (panelFetchSeqRef.current.get(botId) !== seq) return
      const liveSnapshot = new Map(liveBgDuringFetchRef.current.get(botId) ?? [])
      const mergedTasks = Array.isArray(info.backgroundTasks)
        ? overlayLiveBackgroundTasks(info.backgroundTasks, liveSnapshot)
        : undefined
      const mergedInfo: ComputerInfo = mergedTasks !== undefined
        ? { ...info, backgroundTasks: mergedTasks, savedWorkflows }
        : { ...info, savedWorkflows }
      if (mergedTasks !== undefined) {
        setBgTasksByBot((prev) => ({ ...prev, [botId]: mergedTasks }))
      }
      if (panelFor.current === botId) showPanel({ botId, info: mergedInfo })
    } catch (err) {
      if (panelFetchSeqRef.current.get(botId) === seq && panelFor.current === botId) showPanel(null)
      guard(err)
    } finally {
      const remaining = (bgInFlightRef.current.get(botId) ?? 1) - 1
      if (remaining <= 0) {
        bgInFlightRef.current.delete(botId)
        liveBgDuringFetchRef.current.delete(botId)
      } else {
        bgInFlightRef.current.set(botId, remaining)
      }
    }
  }, [guard, showPanel])

  useEffect(() => {
    if (signedOut !== false) return
    // Bootstrap from hello so the socket is already listening when the snapshot is read.
    // A slow or unavailable WebSocket must not prevent HTTP-only startup.
    const fallback = window.setTimeout(() => void resync(), 120)
    const disconnect = connectEvents((e) => {
      if (e.type === 'hello') {
        window.clearTimeout(fallback)
        setStatuses((s) => applyHello(s, e.statuses))
        void resync()
        if (panelFor.current) void loadPanel(panelFor.current)
        setWikiRefreshTick((n) => n + 1)
        setQuietDigestTick((n) => n + 1)
        setProfileUpdatedAt(undefined)
        setProfileTick((n) => n + 1)
        setTeamCharterTick((n) => n + 1)
        return
      }
      if (e.type === 'status') {
        if (e.state === 'thinking') postedRef.current.delete(e.botId)
        const posted = postedRef.current.has(e.botId)
        if (e.state !== 'thinking') postedRef.current.delete(e.botId)
        setStatuses((s) => applyStatus(s, e.botId, e.state, watchingRef.current.includes(e.botId), posted))
        if (e.state !== 'thinking' && panelFor.current === e.botId) void loadPanel(e.botId)
        return
      }
      if (e.type === 'setup.browser') {
        setSetupBrowser(e.browser)
        return
      }
      if (e.type === 'connectors_changed') {
        void loadConnectors().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'mcp_changed') {
        void loadMcpServers().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'channel_qr_updated') {
        // 全局只记刷新次数，配对图只由打开的扫码界面读取。
        setChannelQrUpdates((prev) => ({ ...prev, [e.channelId]: (prev[e.channelId] ?? 0) + 1 }))
        return
      }
      if (e.type === 'channel_status_changed') {
        void loadChannels().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'vault_changed') {
        void loadVault().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'feed_changed') {
        void loadFeed().catch(guard)
        return
      }
      if (e.type === 'goals_changed') {
        void loadGoals().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'spaces_changed') {
        void loadSpaces().catch(guard)
        if (panelFor.current) void loadPanel(panelFor.current)
        return
      }
      if (e.type === 'wiki_changed') {
        setWikiRefreshTick((n) => n + 1)
        return
      }
      if (e.type === 'quiet_digest_changed') {
        setQuietDigestTick((n) => n + 1)
        return
      }
      if (e.type === 'background_task_changed') {
        applyBackgroundTaskUpdate(e.botId, e.task, { patchMessage: true })
        return
      }
      if (e.type === 'team_charter_changed') {
        if (e.threadId === threadIdRef.current) setTeamCharterTick((n) => n + 1)
        return
      }
      if (e.type === 'profile_changed') {
        setProfileUpdatedAt(e.updatedAt)
        setProfileTick((n) => n + 1)
        return
      }
      if (e.type === 'desktop_ax_status') {
        if (panelFor.current === e.botId) {
          setPanel((curr) => (
            curr && curr.botId === e.botId && curr.info?.desktopAx
              ? {
                  ...curr,
                  info: {
                    ...curr.info,
                    desktopAx: {
                      ...curr.info.desktopAx,
                      focusState: e.focusState,
                      activeApp: e.activeApp,
                      lastYieldedAt: e.lastYieldedAt,
                    },
                  },
                }
              : curr
          ))
        }
        return
      }
      if (e.type === 'dispatch_plan_changed') {
        applyDispatchPlanUpdate(e.threadId, e.plan)
        if (panelFor.current && (e.plan.status === 'completed' || e.plan.status === 'failed' || e.plan.status === 'cancelled')) {
          void loadPanel(panelFor.current)
        }
        return
      }
      if (e.type !== 'message') return // 更新的网关发来不认识的事件，不归这里管
      if (e.message.sender !== 'user' && e.message.kind !== 'activity') postedRef.current.add(e.message.sender)
      // 就地更新的旧消息（activity 卡片收尾、审批 chip 翻转）不该顶掉更新的那条预览；没变就不换数组引用
      setConversations((cs) => {
        const idx = cs.findIndex((c) => c.id === e.threadId)
        if (idx === -1 || e.message.id < (cs[idx]!.last_message?.id ?? 0)) return cs
        const next = [...cs]
        next[idx] = { ...cs[idx]!, last_message: e.message }
        return next
      })
      // 审批、问题、登录请求或用户开口回应，侧栏计数与今日动态 Needs You 同步刷新
      if (['approval_request', 'approval_resolved', 'question', 'login_request'].includes(e.message.kind) || e.message.sender === 'user') {
        void refreshConversations().catch(guard)
        void loadFeed().catch(guard)
      }
      // 面板开着时，记忆规则变动、规矩提议、晨报汇总、放行规则落地或后台任务/流水线结束都实时刷新（步骤更新由事件就地修补，避免频繁拉 /computer）
      if (panelFor.current) {
        const settledBg = e.message.kind === 'background_task' && (() => {
          const st = (e.message.payload as BackgroundTaskPayload | null)?.status
          return st === 'completed' || st === 'failed' || st === 'cancelled'
        })()
        const settledDispatch = e.message.kind === 'dispatch_plan' && (() => {
          const st = (e.message.payload as DispatchPlanPayload | null)?.status
          return st === 'completed' || st === 'failed' || st === 'cancelled'
        })()
        if (settledBg || settledDispatch || ['memory_updated', 'approval_resolved', 'activity', 'rule_proposal', 'quiet_digest'].includes(e.message.kind)) {
          void loadPanel(panelFor.current)
        }
      }
      threadCacheRef.current.upsertMessage(e.threadId, e.message)
      if (e.threadId === threadIdRef.current) {
        if (inFlightFetches.current > 0) {
          liveDuringFetch.current.set(e.message.id, e.message)
          if (e.message.kind === 'dispatch_plan') {
            const pid = (e.message.payload as DispatchPlanPayload | null)?.planId
            if (pid) livePlansDuringFetchRef.current.get(e.threadId)?.delete(pid)
          }
        }
        // 同 id 就替换：审批 chip 被放行、activity 卡片多了一步，都是就地更新
        setMessages((ms) => {
          const at = ms.findIndex((m) => m.id === e.message.id)
          const next = at === -1 ? [...ms, e.message] : ms.map((m, idx) => (idx === at ? e.message : m))
          threadCacheRef.current.set(e.threadId, next, isThreadPinned)
          return next
        })
      }
    }, { onSignedOut: signOut })
    return () => { window.clearTimeout(fallback); disconnect() }
  }, [signedOut, resync, refreshConversations, loadConnectors, loadMcpServers, loadChannels, loadVault, loadFeed, loadGoals, loadSpaces, loadPanel, applyBackgroundTaskUpdate, applyDispatchPlanUpdate, guard, signOut, isThreadPinned])

  const waiting = conversations.reduce((sum, c) => sum + (c.pending ?? 0), 0)
  useEffect(() => {
    document.title = waiting ? `(${waiting}) OpenSuperBot` : 'OpenSuperBot'
  }, [waiting])

  const openScreen = () => {
    if (!selected || selected.kind !== 'dm') return
    const botId = selected.members[0]
    if (!botId) return
    if (panel?.botId === botId && !panel.info) return // 已经在等它醒了
    // 已经开着就原地刷新，不闪回加载态；没开就先把面板亮出来
    showPanel({ botId, info: panel?.botId === botId ? panel.info : null })
    void loadPanel(botId)
  }

  const toggleScreen = () => {
    if (!selected || selected.kind !== 'dm') return
    const botId = selected.members[0]
    if (!botId) return
    if (panel?.botId === botId) {
      showPanel(null)
      return
    }
    openScreen()
  }

  const runRoutine = async (id: number, action: RoutineAction) => {
    try {
      await updateRoutine(id, action)
      if (panel) await loadPanel(panel.botId)
    } catch (err) {
      guard(err)
    }
  }

  const onRoutine = (id: number, action: RoutineAction) => {
    if (action === 'delete') {
      setConfirmDialog({
        message: t('app.confirmDeleteRoutine'),
        confirmLabel: t('confirm.delete'),
        run: () => { void runRoutine(id, action) },
      })
      return
    }
    void runRoutine(id, action)
  }

  const onRevokeRule = async (id: number) => {
    try {
      await revokeRule(id)
      if (panel) await loadPanel(panel.botId)
    } catch (err) {
      guard(err)
    }
  }

  const onResolveRuleProposal = useCallback(
    async (proposalId: number, decision: 'accept' | 'dismiss', rule?: string) => {
      try {
        const res = await resolveRuleProposal(proposalId, decision, rule)
        setMessages((ms) => {
          let changed = false
          const next = ms.map((m) => {
            if (m.kind !== 'rule_proposal') return m
            const payload = m.payload as RuleProposalPayload | null
            if (!payload || payload.proposalId !== proposalId || payload.status !== 'pending') return m
            changed = true
            const originalRule = payload.rule
            const updated: Message = {
              ...m,
              payload: {
                ...payload,
                status: res.proposal.status,
                rule: res.proposal.rule,
                edited: res.proposal.status === 'accepted' && res.proposal.rule !== originalRule,
                resolvedAt: res.proposal.resolvedAt ?? Date.now(),
              },
            }
            if (inFlightFetches.current > 0) liveDuringFetch.current.set(updated.id, updated)
            return updated
          })
          return changed ? next : ms
        })
      } catch (err: unknown) {
        if (err instanceof SignedOut) {
          setSignedOut(true)
          return
        }
        if (err instanceof ApiError && err.status === 409) {
          const current = threadIdRef.current
          if (current) void loadMessages(current).catch(guard)
          else void resync()
          throw err
        }
        guard(err)
        throw err
      }
    },
    [guard, loadMessages, resync],
  )

  const onSteerBackgroundTask = useCallback(
    async (taskId: string, note: string) => {
      try {
        const res = await steerBackgroundTask(taskId, note)
        applyBackgroundTaskUpdate(res.task.botId, res.task, { patchMessage: true })
      } catch (err: unknown) {
        if (err instanceof SignedOut) {
          setSignedOut(true)
          return
        }
        if (err instanceof ApiError && err.status === 409) {
          const currentThread = threadIdRef.current
          const currentBot = panelFor.current ?? selectedDmBotIdRef.current
          if (currentThread) void loadMessages(currentThread).catch(guard)
          else void resync()
          if (currentBot) void loadBackgroundTasks(currentBot)
          throw err
        }
        guard(err)
        throw err
      }
    },
    [applyBackgroundTaskUpdate, guard, loadBackgroundTasks, loadMessages, resync],
  )

  const onCancelBackgroundTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await cancelBackgroundTask(taskId)
        applyBackgroundTaskUpdate(res.task.botId, res.task, { patchMessage: true })
      } catch (err: unknown) {
        if (err instanceof SignedOut) {
          setSignedOut(true)
          return
        }
        if (err instanceof ApiError && err.status === 409) {
          const currentThread = threadIdRef.current
          const currentBot = panelFor.current ?? selectedDmBotIdRef.current
          if (currentThread) void loadMessages(currentThread).catch(guard)
          else void resync()
          if (currentBot) void loadBackgroundTasks(currentBot)
          throw err
        }
        guard(err)
        throw err
      }
    },
    [applyBackgroundTaskUpdate, guard, loadBackgroundTasks, loadMessages, resync],
  )

  const onStartDispatchPlan = useCallback(
    async (planId: string) => {
      try {
        const res = await startDispatchPlan(planId)
        applyDispatchPlanUpdate(res.plan.threadId, res.plan)
      } catch (err: unknown) {
        if (err instanceof SignedOut) {
          setSignedOut(true)
          return
        }
        if (err instanceof ApiError && err.status === 409) {
          const currentThread = threadIdRef.current
          if (currentThread) void loadMessages(currentThread).catch(guard)
          else void resync()
          throw err
        }
        guard(err)
        throw err
      }
    },
    [applyDispatchPlanUpdate, guard, loadMessages, resync],
  )

  const onCancelDispatchPlan = useCallback(
    async (planId: string) => {
      try {
        const res = await cancelDispatchPlan(planId)
        applyDispatchPlanUpdate(res.plan.threadId, res.plan)
      } catch (err: unknown) {
        if (err instanceof SignedOut) {
          setSignedOut(true)
          return
        }
        if (err instanceof ApiError && err.status === 409) {
          const currentThread = threadIdRef.current
          if (currentThread) void loadMessages(currentThread).catch(guard)
          else void resync()
          throw err
        }
        guard(err)
        throw err
      }
    },
    [applyDispatchPlanUpdate, guard, loadMessages, resync],
  )

  const onForgetRule = (rule: string) => {
    if (!panel) return
    const botId = panel.botId
    setConfirmDialog({
      message: t('app.confirmForgetRule', { rule }),
      confirmLabel: t('confirm.forget'),
      run: () => {
        void forgetMemoryRule(botId, rule).then(() => loadPanel(botId)).catch(guard)
      },
    })
  }

  /** 本机模式的两个动作：网关拒了（没沙箱、自检失败）就把原因抛回面板显示；不管成败都刷新面板 */
  const panelAction = async <T,>(run: (botId: string) => Promise<T>): Promise<T | undefined> => {
    if (!panel) return
    try {
      return await run(panel.botId)
    } catch (err) {
      if (err instanceof SignedOut) { setSignedOut(true); return }
      throw err
    } finally {
      await loadPanel(panel.botId)
    }
  }
  const onWindowDone = () => panelAction((botId) => setComputerWindow(botId, false))
  const onShell = (enabled: boolean) => panelAction((botId) => setComputerShell(botId, enabled))
  const onDesktopAx = (patch: { enabled?: boolean; allowedApps?: string[] }) =>
    panelAction(async (botId) => { await updateComputerDesktopAx(botId, patch) })
  const onListDesktopAxApps = async (signal?: AbortSignal) => {
    if (!panel) return []
    try {
      const res = await fetchDesktopAxApps(panel.botId, signal)
      return res.apps
    } catch (err) {
      if (err instanceof SignedOut) { setSignedOut(true); return [] }
      throw err
    }
  }
  const onWorkflowStartRecording = (title: string, intent: string) =>
    panelAction((botId) => startWorkflowRecording(botId, title, intent))
  const onWorkflowStopRecording = () => panelAction(async (botId) => { await stopWorkflowRecording(botId) })
  const onWorkflowCancelRecording = () => panelAction((botId) => cancelWorkflowRecording(botId))
  const onWorkflowUpdateDraft = (draftId: string, trace: WorkflowTrace) =>
    panelAction((botId) => updateWorkflowDraft(botId, draftId, trace))
  const onWorkflowSaveDraft = (draftId: string, trace: WorkflowTrace) =>
    panelAction(async (botId) => { await saveWorkflowDraft(botId, draftId, trace) })
  const onWorkflowDiscardDraft = (draftId: string) =>
    panelAction((botId) => discardWorkflowDraft(botId, draftId))
  const onWorkflowDelete = (workflowId: string) =>
    panelAction((botId) => deleteWorkflow(botId, workflowId))
  const onWorkflowRun = (workflowId: string, bindings: Record<string, string>) =>
    panelAction(async (botId) => { await runWorkflow(botId, workflowId, bindings) })
  const onWorkflowStopRun = (runId: string) =>
    panelAction((botId) => stopWorkflowRun(botId, runId))

  const onToggleConnector = (connectorId: string, granted: boolean) => panelAction(async (botId) => {
    const current = panel?.botId === botId && panel.info?.connectors
      ? panel.info.connectors.filter((c) => c.granted).map((c) => c.id)
      : (connectors?.botGrants[botId] ?? [])
    const nextIds = granted
      ? (current.includes(connectorId) ? current : [...current, connectorId])
      : current.filter((id) => id !== connectorId)
    const res = await setBotConnectors(botId, nextIds)
    setConnectors((prev) => (prev ? { ...prev, botGrants: { ...prev.botGrants, [botId]: res.connectorIds } } : prev))
  })
  const onToggleMcpServer = (serverId: string, granted: boolean) => panelAction(async (botId) => {
    const current = panel?.botId === botId && panel.info?.mcpServers
      ? panel.info.mcpServers.filter((s) => s.granted).map((s) => s.id)
      : (mcpServers?.botGrants[botId] ?? [])
    const nextIds = granted
      ? (current.includes(serverId) ? current : [...current, serverId])
      : current.filter((id) => id !== serverId)
    await setBotMcpServers(botId, nextIds)
    setMcpServers((prev) => {
      if (!prev) return prev
      const servers = prev.servers.map((s) => {
        const has = s.grantedBotIds.includes(botId)
        const wants = nextIds.includes(s.id)
        if (has === wants) return s
        return {
          ...s,
          grantedBotIds: wants ? [...s.grantedBotIds, botId] : s.grantedBotIds.filter((id) => id !== botId),
        }
      })
      return { servers, botGrants: { ...prev.botGrants, [botId]: nextIds } }
    })
  })
  const onSetChannelAccess = (channelId: string, access: 'none' | 'read' | 'send') => panelAction(async (botId) => {
    const existing = panel?.botId === botId && panel.info?.channels
      ? panel.info.channels
          .filter((c) => c.canRead || c.canSend)
          .map((c) => ({ channelId: c.id, canRead: c.canRead, canSend: c.canSend }))
      : (channels?.botGrants[botId] ?? [])
    const res = await setBotChannels(botId, withChannelAccess(existing, channelId, access))
    applyChannels(res.state)
  })
  const onToggleVaultItem = (itemId: string, granted: boolean) => panelAction(async (botId) => {
    const current = panel?.botId === botId && panel.info?.vaultItems
      ? panel.info.vaultItems.filter((v) => v.granted).map((v) => v.id)
      : (vault?.botGrants[botId] ?? [])
    const nextIds = granted
      ? (current.includes(itemId) ? current : [...current, itemId])
      : current.filter((id) => id !== itemId)
    const res = await setBotVaultItems(botId, nextIds)
    setVault(res.snapshot)
  })
  const onSetSpaceRole = (spaceId: string, role: SpaceRole | null) => panelAction(async (botId) => {
    const res = await setBotSpaceRole(botId, spaceId, role)
    applySpacesSnapshot(res.snapshot)
  })

  const hire = async (name: string, role: string) => {
    try {
      const bot = await createBot(name, role)
      setHiring(false)
      setHireError(undefined)
      await refreshConversations()
      setSelectedId(`dm:${bot.id}`)
      setActiveView('thread')
      await Promise.all([loadRoster(), loadLlms(), loadConnectors(), loadMcpServers(), loadChannels(), loadVault()])
    } catch (err) {
      if (err instanceof SignedOut) setSignedOut(true)
      else setHireError(err instanceof ApiError ? errorText(t, err) : err instanceof Error ? err.message : String(err))
    }
  }

  /** 向导走完：进 Chief 的对话；点了示例任务就替人发出去 */
  const finishSetup = (task?: string) => {
    setWizard(false)
    void loadLlms().catch(guard) // 向导里可能换了模型或切到了演示模式：标题栏的模型标签要跟上
    const chief = `dm:${setup?.chiefId ?? 'chief'}`
    if (!conversations.length) void refreshConversations().catch(guard)
    setSelectedId(chief)
    setActiveView('thread')
    if (task) sendMessage(chief, task).catch(guard)
  }

  /** 从设置页重开向导：先拿最新的电脑情况，拿不到就不开（老网关） */
  const reopenWizard = async () => {
    try {
      const s = await fetchSetup()
      if (!s) return
      setSetup(s)
      setSettingsOpen(false)
      setWizard(true)
    } catch (err) {
      guard(err)
    }
  }
  const toggleDrawer = useCallback((next: boolean, remember = false) => {
    setDrawerOpen(next)
    if (remember && !window.matchMedia?.('(max-width: 1120px)').matches) {
      try { window.localStorage.setItem('osb_drawer_open', String(next)) } catch { /* ignore */ }
    }
  }, [])
  const selectConversation = useCallback((id: string) => {
    manualViewRef.current = true
    hasUserPickedThreadRef.current = true
    setSelectedId(id)
    setActiveView('thread')
    // 清掉旧的 #thread= / #today / #feed / #ideas / #goals / #spaces / #space=，避免通知再次点击同一路径时不触发 hashchange
    if (
      window.location.hash.startsWith('#thread=')
      || window.location.hash.startsWith('#space=')
      || ['#feed', '#today', '#ideas', '#goals', '#tracking', '#spaces'].includes(window.location.hash)
    ) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
  }, [])
  const selectFromSidebar = useCallback((id: string) => {
    hasUserPickedThreadRef.current = true
    if (activeView === 'feed' && feed) {
      setSelectedId(id)
      showPanel(null)
      toggleDrawer(true)
      return
    }
    selectConversation(id)
  }, [activeView, feed, selectConversation, showPanel, toggleDrawer])
  const changeTodayTab = useCallback((next: TodayTab) => {
    manualViewRef.current = true
    setTodayTab(next)
    setWorkId(null)
    const nextHash =
      next === 'spaces'
        ? (selectedSpaceId ? `#space=${encodeURIComponent(selectedSpaceId)}` : '#spaces')
        : next === 'goals'
          ? '#goals'
          : next === 'ideas'
            ? '#ideas'
            : next === 'today'
              ? '#today'
              : '#feed'
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`)
    }
    if (next === 'spaces') void loadSpaces().catch(guard)
    else if (next === 'goals') {
      void loadGoals().catch(guard)
      void loadFeed().catch(guard)
    } else {
      void loadFeed().catch(guard)
      if (next === 'today') void loadGoals().catch(guard)
    }
  }, [guard, loadFeed, loadGoals, loadSpaces, selectedSpaceId])
  const selectNav = useCallback((nav: PrimaryNavKey) => {
    manualViewRef.current = true
    setActiveView('feed')
    changeTodayTab(nav)
  }, [changeTodayTab])
  const openFeed = useCallback(() => {
    selectNav('briefings')
  }, [selectNav])
  const selectSpace = useCallback((spaceId: string | null) => {
    setSelectedSpaceId(spaceId)
    const nextHash = spaceId ? `#space=${encodeURIComponent(spaceId)}` : '#spaces'
    if (window.location.hash !== nextHash) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`)
    }
  }, [])
  const openBotComputer = useCallback((botId: string) => {
    if (activeView === 'feed' && feed) {
      setSelectedId(`dm:${botId}`)
      toggleDrawer(true)
    } else {
      selectConversation(`dm:${botId}`)
    }
    showPanel({ botId, info: panel?.botId === botId ? panel.info : null })
    void loadPanel(botId)
  }, [activeView, feed, loadPanel, panel, selectConversation, showPanel, toggleDrawer])
  const pickCompanionThread = useCallback((fallbackThreadId: string): string => {
    const chiefThread = `dm:${setup?.chiefId ?? 'chief'}`
    if (conversations.some((c) => c.id === chiefThread)) return chiefThread
    return fallbackThreadId
  }, [conversations, setup?.chiefId])
  const followupInDrawer = useCallback((item: FeedItem) => {
    const target = pickCompanionThread(item.threadId)
    setSelectedId(target)
    showPanel(null)
    toggleDrawer(true)
    setPrefillDraft({
      key: Date.now() + Math.random(), threadId: target, sourceFeedId: item.id,
      text: t('feed.followupPrefill', { title: item.title }),
    })
  }, [pickCompanionThread, showPanel, t, toggleDrawer])
  const generateBriefingInDrawer = useCallback((item: FeedItem) => {
    const target = pickCompanionThread(item.threadId)
    setSelectedId(target)
    showPanel(null)
    toggleDrawer(true)
    setPrefillDraft({
      key: Date.now() + Math.random(), threadId: target, sourceFeedId: item.id,
      text: t('feed.briefingPrompt', { title: item.title, summary: item.summary }),
    })
  }, [pickCompanionThread, showPanel, t, toggleDrawer])
  const toggleTheme = useCallback(() => {
    const next: ThemeSetting = resolvedTheme === 'dark' ? 'light' : 'dark'
    onTheme(next)
    void saveSettings({ theme: next }).catch(() => {})
  }, [onTheme, resolvedTheme])
  const openTodosCount = useMemo(
    () => (feed?.todos ?? []).filter((td) => td.status === 'open').length,
    [feed?.todos],
  )
  const hireScrimDown = useRef(false)

  if (signedOut) return <SignIn />
  if (wizard && setup) {
    return (
      <SetupWizard
        setup={setup}
        providers={providers}
        browser={setupBrowser ?? setup.computers.browser}
        language={language}
        onLanguage={onLanguage}
        onBrowser={setSetupBrowser}
        onConnections={setLlms}
        onDone={finishSetup}
        main={llms?.connections.find((c) => c.builtIn)}
        {...(setup.needsSetup ? {} : { onCancel: () => { setWizard(false); void loadLlms().catch(guard) } })}
      />
    )
  }

  const hasConnectors = Boolean(connectors || mcpServers || channels)
  const connectorsAttention = Boolean(
    connectors?.accounts.some((a) => a.status === 'expired' || a.status === 'failed')
    || mcpServers?.servers.some((s) => s.enabled && s.status === 'error')
    || channels?.channels.some((c) => c.status === 'needs_permission' || c.status === 'error'),
  )
  const thinking = selected ? selected.members.some((id) => statuses[id] === 'thinking') : false
  // 单聊里才说得出「这位同事看不看得了图」；群里各人各样，不提
  const seesImages = llms && selected?.kind === 'dm' && selected.members[0] ? botSeesImages(llms, selected.members[0]) : undefined
  // 这个对话里谁在用演示模型：按每位同事实际用的模型算；老网关没有连接信息就看 /api/setup 的 demo
  const inDemo = selected
    ? selected.members.filter((id) => (llms ? botModel(llms, id) === 'stub' : Boolean(setup?.demo)))
    : []
  const demoBanner = selected && inDemo.length ? (
    <DemoBanner
      {...(inDemo.length < selected.members.length ? { names: inDemo.map((id) => roster[id]?.name ?? id) } : {})}
      onConnect={() => void reopenWizard()}
    />
  ) : null
  const activeBgCount = selectedDmBotId
    ? (bgTasksByBot[selectedDmBotId] ?? []).filter(isActiveBgTask).length
    : 0
  const dmHeaderExtra = selected?.kind === 'dm' && selectedDmBotId && (activeBgCount > 0 || llms) ? (
    <>
      {activeBgCount > 0 ? (
        <button
          type="button"
          className="header-bg-pill"
          onClick={openScreen}
          title={t('thread.openComputer')}
        >
          <span className="header-bg-pill-dot" aria-hidden="true" />
          <span>
            ⚡ {activeBgCount === 1
              ? t('bgTask.activePillOne')
              : t('bgTask.activePillMany', { count: activeBgCount })}
          </span>
        </button>
      ) : null}
      {llms ? (
        <BotModelChip botId={selectedDmBotId} state={llms} providers={providers} onOpen={() => setPickerFor(selectedDmBotId)} />
      ) : null}
    </>
  ) : null
  const groupHeaderExtra = selected?.kind === 'group' ? (
    <button
      type="button"
      className="header-charter-btn"
      onClick={() => setCharterOpen(true)}
      title={t('teamCharter.title')}
    >
      <BookOpenIcon size={14} />
      <span>{t('teamCharter.button')}</span>
    </button>
  ) : null

  const commonThreadProps = selected ? {
    conversation: selected,
    messages,
    thinking,
    roster,
    drafts: drafts.current,
    onPrefillConsumed: (key: number) => setPrefillDraft((pending) => pending?.key === key ? null : pending),
    onSend: (text: string, mentions?: string[], attachments?: string[], sourceFeedId?: string) => (threadId
      ? sendMessage(threadId, text, mentions, attachments, sourceFeedId).catch((err: unknown) => { guard(err); throw err })
      : undefined),
    files: {
      upload: (file: File, mime: string, signal?: AbortSignal) => uploadFile(file, mime, signal).catch((err: unknown) => {
        if (err instanceof SignedOut) setSignedOut(true)
        throw err
      }),
      discard: (id: string) => { removeUpload(id).catch(guard) },
      remove: (id: string) => { removeUpload(id).catch(guard) },
      ...(seesImages === undefined ? {} : { seesImages }),
    },
    onDecide: (approvalId: number, decision: 'approve' | 'discard', remember?: RuleDuration, items?: number[], edit?: ApprovalEditInput) => (
      resolveApproval(approvalId, decision, remember, items, edit).catch((err: unknown) => {
        if (err instanceof SignedOut) { setSignedOut(true); return }
        if (edit !== undefined) throw err
        guard(err)
      })
    ),
    onAnswer: (messageId: number, choices: string[]) => answerQuestion(messageId, choices).catch((err) => { guard(err); throw err }),
    onResolveRuleProposal,
    onSteerBackgroundTask,
    onCancelBackgroundTask,
    onStartDispatchPlan,
    onCancelDispatchPlan,
    onOpenScreen: openScreen,
    onToggleScreen: toggleScreen,
    panelOpen: Boolean(selected.kind === 'dm' && selected.members[0] && panel?.botId === selected.members[0]),
    onStop: () => { if (threadId) stopThread(threadId).catch(guard) },
    banner: demoBanner,
    headerExtra: selected.kind === 'group' ? groupHeaderExtra : dmHeaderExtra,
  } : null

  return (
    <div className="app">
      <Sidebar
        conversations={conversations}
        selectedId={viewingFeed ? null : (selected?.id ?? null)}
        drawerThreadId={activeView === 'feed' && drawerOpen ? (selected?.id ?? null) : null}
        statuses={statuses}
        onSelect={selectFromSidebar}
        onNewBot={() => { setHireError(undefined); setHiring(true) }}
        onSearch={() => { setSidebarOpen(false); setCmdkOpen(true) }}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        resolvedTheme={resolvedTheme}
        onToggleTheme={toggleTheme}
        {...(feed ? {
          onFeed: openFeed,
          feedSelected: activeView === 'feed',
          activeNav: activeView === 'feed' ? todayTab : null,
          onSelectNav: selectNav,
          feedPending: feed.needsYou.length,
          feedUnread: feed.unreadCount,
          ideasCount: feed.ideas.length,
          goalsCount: openTodosCount + (goals?.activeCount ?? 0),
          spacesCount: spaces?.spaces.length,
          hasSpaces: Boolean(spaces),
        } : {})}
        {...(llms ? { onModels: () => setModelsOpen(true) } : {})}
        {...(hasConnectors ? { onConnectors: () => setConnectorsOpen(true), connectorsAttention } : {})}
        {...(vault ? { onVault: () => setVaultOpen(true) } : {})}
        onWiki={() => setWikiOpen(true)}
        {...(setup ? { onSettings: () => setSettingsOpen(true), onHelp: () => void reopenWizard() } : {})}
      />
      {activeView === 'feed' && feed ? (
        <>
          <FeedView
            workspace={{
              rows, selectedId: workId, select: setWorkId,
              onStart: onStartDispatchPlan, onCancelPlan: onCancelDispatchPlan,
              onSteer: onSteerBackgroundTask, onCancelTask: onCancelBackgroundTask,
            }}
            state={feed}
            roster={roster}
            tab={todayTab}
            hideTopTabs
            externalTopicFormTrigger={topicFormTrigger}
            onFollowupInDrawer={selected ? followupInDrawer : undefined}
            onGenerateBriefing={selected ? generateBriefingInDrawer : undefined}
            drawerCollapsed={!drawerOpen}
            onOpenDrawer={selected ? () => toggleDrawer(true, true) : undefined}
            onTabChange={changeTodayTab}
            goals={goals}
            onGoalsChange={setGoals}
            onRefreshGoals={loadGoals}
            spaces={spaces}
            onSpacesChange={applySpacesSnapshot}
            selectedSpaceId={selectedSpaceId}
            onSelectSpace={selectSpace}
            onDesignSpaceWithBot={async (botId, prompt) => {
              const target = `dm:${botId}`
              setSelectedId(target)
              showPanel(null)
              toggleDrawer(true)
              try {
                await sendMessage(target, prompt)
              } catch (err) {
                guard(err)
                throw err
              }
            }}
            onChange={applyFeedChange}
            onOpenMeetingNotes={() => setMeetingNotesOpen(true)}
            onOpenThread={(tid) => {
              setSelectedId(tid)
              showPanel(null)
              toggleDrawer(true)
            }}
            onOpenComputer={openBotComputer}
            onDecide={(approvalId, decision, remember, items, edit) => (
              resolveApproval(approvalId, decision, remember, items, edit).then(() => {
                void loadFeed().catch(guard)
              }).catch((err: unknown) => {
                if (err instanceof SignedOut) { setSignedOut(true); return }
                if (edit !== undefined) throw err
                guard(err)
              })
            )}
            onAnswer={(messageId, choices) => answerQuestion(messageId, choices).then(() => {
              void loadFeed().catch(guard)
            }).catch((err) => { guard(err); throw err })}
            onToggleSidebar={() => setSidebarOpen((o) => !o)}
            onSignedOut={signOut}
          />
          {drawerOpen && selected && commonThreadProps ? (
            <>
              <div className="drawer-scrim" onClick={() => toggleDrawer(false)} aria-hidden="true" />
              {panel && selected.kind === 'dm' && selected.members[0] === panel.botId ? (
                <aside className="right-drawer-shell" aria-label={selected.title}>
                  <div className="right-drawer-bar">
                    <div className="right-drawer-tabs" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={false}
                        className="right-drawer-tab"
                        onClick={() => showPanel(null)}
                      >
                        {t('drawer.tabChat')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected
                        className="right-drawer-tab active"
                      >
                        {t('drawer.tabComputer')}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="editorial-icon-btn"
                      onClick={() => toggleDrawer(false, true)}
                      aria-label={t('drawer.collapse')}
                      title={t('drawer.collapse')}
                    >
                      <PanelRightIcon size={15} />
                    </button>
                  </div>
                  <ComputerPanel
                    info={panel.info}
                    botName={selected.title}
                    onClose={() => showPanel(null)}
                    onRoutine={onRoutine}
                    onRevokeRule={(id) => { void onRevokeRule(id) }}
                    onForgetRule={onForgetRule}
                    onWindowDone={onWindowDone}
                    onShell={onShell}
                    onDesktopAx={onDesktopAx}
                    onListDesktopAxApps={onListDesktopAxApps}
                    onWorkflowStartRecording={onWorkflowStartRecording}
                    onWorkflowStopRecording={onWorkflowStopRecording}
                    onWorkflowCancelRecording={onWorkflowCancelRecording}
                    onWorkflowUpdateDraft={onWorkflowUpdateDraft}
                    onWorkflowSaveDraft={onWorkflowSaveDraft}
                    onWorkflowDiscardDraft={onWorkflowDiscardDraft}
                    onWorkflowDelete={onWorkflowDelete}
                    onWorkflowRun={onWorkflowRun}
                    onWorkflowStopRun={onWorkflowStopRun}
                    onToggleConnector={onToggleConnector}
                    onSetChannelAccess={onSetChannelAccess}
                    onToggleMcpServer={onToggleMcpServer}
                    onToggleVaultItem={onToggleVaultItem}
                    onSetSpaceRole={onSetSpaceRole}
                    onSteerBackgroundTask={onSteerBackgroundTask}
                    onCancelBackgroundTask={onCancelBackgroundTask}
                  />
                </aside>
              ) : (
                <Thread
                  {...commonThreadProps}
                  variant="drawer"
                  prefillDraft={prefillDraft}
                  onCollapseDrawer={() => toggleDrawer(false, true)}
                  onExpandToFull={() => selectConversation(selected.id)}
                />
              )}
            </>
          ) : null}
        </>
      ) : selected && commonThreadProps ? (
        <Thread
          {...commonThreadProps}
          variant="full"
          prefillDraft={prefillDraft}
          onToggleSidebar={() => setSidebarOpen((o) => !o)}
        />
      ) : (
        <main className="thread thread-empty">
          <button
            type="button"
            className="mobile-menu-btn"
            onClick={() => setSidebarOpen((o) => !o)}
            aria-label={t('sidebar.toggle')}
            title={t('sidebar.toggle')}
            style={{ position: 'absolute', top: 14, left: 14 }}
          >
            <SidebarIcon size={15} />
          </button>
          {t('app.noTeammates')}
        </main>
      )}
      {!viewingFeed && panel && selected?.kind === 'dm' && selected.members[0] === panel.botId ? (
        <ComputerPanel
          info={panel.info}
          botName={selected?.title ?? ''}
          onClose={() => showPanel(null)}
          onRoutine={onRoutine}
          onRevokeRule={(id) => { void onRevokeRule(id) }}
          onForgetRule={onForgetRule}
          onWindowDone={onWindowDone}
          onShell={onShell}
          onDesktopAx={onDesktopAx}
          onListDesktopAxApps={onListDesktopAxApps}
          onWorkflowStartRecording={onWorkflowStartRecording}
          onWorkflowStopRecording={onWorkflowStopRecording}
          onWorkflowCancelRecording={onWorkflowCancelRecording}
          onWorkflowUpdateDraft={onWorkflowUpdateDraft}
          onWorkflowSaveDraft={onWorkflowSaveDraft}
          onWorkflowDiscardDraft={onWorkflowDiscardDraft}
          onWorkflowDelete={onWorkflowDelete}
          onWorkflowRun={onWorkflowRun}
          onWorkflowStopRun={onWorkflowStopRun}
          onToggleConnector={onToggleConnector}
          onSetChannelAccess={onSetChannelAccess}
          onToggleMcpServer={onToggleMcpServer}
          onToggleVaultItem={onToggleVaultItem}
          onSetSpaceRole={onSetSpaceRole}
          onSteerBackgroundTask={onSteerBackgroundTask}
          onCancelBackgroundTask={onCancelBackgroundTask}
        />
      ) : null}
      {cmdkOpen ? (
        <CommandPalette
          rows={rows}
          onPickWork={(id) => {
            selectNav('today')
            setWorkId(id)
            if (window.matchMedia?.('(max-width: 1120px)').matches) toggleDrawer(false)
          }}
          conversations={conversations}
          feed={feed}
          goals={goals}
          spaces={spaces}
          onSelectNav={feed ? selectNav : undefined}
          onSelectConversation={selectFromSidebar}
          onSelectSpace={(id) => selectSpace(id)}
          onNewTopic={feed ? () => {
            selectNav('briefings')
            setTopicFormTrigger((n) => n + 1)
          } : undefined}
          onOpenMeetingNotes={() => setMeetingNotesOpen(true)}
          onOpenSettings={setup ? () => setSettingsOpen(true) : undefined}
          onOpenModels={llms ? () => setModelsOpen(true) : undefined}
          onToggleTheme={toggleTheme}
          onClose={() => setCmdkOpen(false)}
        />
      ) : null}
      {settingsOpen && !modelsOpen && !connectorsOpen && !vaultOpen && !wikiOpen && !meetingNotesOpen ? (
        <SettingsDialog
          llms={llms}
          providers={providers}
          browser={setupBrowser}
          language={language}
          onLanguage={onLanguage}
          theme={theme}
          onTheme={onTheme}
          onBrowser={setSetupBrowser}
          onModels={() => setModelsOpen(true)}
          onWizard={() => void reopenWizard()}
          quietDigestTick={quietDigestTick}
          profileTick={profileTick}
          profileUpdatedAt={profileUpdatedAt}
          onSignedOut={signOut}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
      {llms && modelsOpen ? (
        <ModelsDialog state={llms} providers={providers} roster={roster} onChange={setLlms} onSignedOut={signOut} onClose={() => setModelsOpen(false)} />
      ) : null}
      {hasConnectors && connectorsOpen ? (
        <ConnectorsDialog
          state={connectors ?? EMPTY_CONNECTORS}
          roster={roster}
          onChange={(next) => {
            setConnectors(next)
            if (panelFor.current) void loadPanel(panelFor.current)
          }}
          mcpState={mcpServers}
          onMcpChange={(next) => {
            setMcpServers(next)
            if (panelFor.current) void loadPanel(panelFor.current)
          }}
          channelsState={channels}
          channelQrUpdates={channelQrUpdates}
          onChannelsChange={(next) => {
            applyChannels(next)
            if (panelFor.current) void loadPanel(panelFor.current)
          }}
          {...(!connectors && mcpServers ? { initialTab: 'mcp' as const } : !connectors && channels ? { initialTab: 'channels' as const } : {})}
          onSignedOut={signOut}
          onClose={() => setConnectorsOpen(false)}
        />
      ) : null}
      {vault && vaultOpen ? (
        <VaultDialog
          state={vault}
          roster={roster}
          onChange={(next) => {
            setVault(next)
            if (panelFor.current) void loadPanel(panelFor.current)
          }}
          onSignedOut={signOut}
          onClose={() => setVaultOpen(false)}
        />
      ) : null}
      {wikiOpen ? (
        <WikiDialog
          roster={roster}
          refreshTick={wikiRefreshTick}
          initialPageId={wikiInitialPageId}
          onOpenMeetingNotes={() => {
            setWikiOpen(false)
            setWikiInitialPageId(null)
            setMeetingNotesOpen(true)
          }}
          onClose={() => {
            setWikiOpen(false)
            setWikiInitialPageId(null)
          }}
          onSignedOut={signOut}
        />
      ) : null}
      {meetingNotesOpen ? (
        <MeetingNotesDialog
          roster={roster}
          onOpenWikiPage={(pageId) => {
            setMeetingNotesOpen(false)
            setWikiInitialPageId(pageId)
            setWikiOpen(true)
          }}
          onCommitted={() => {
            setWikiRefreshTick((n) => n + 1)
            void loadFeed().catch(guard)
          }}
          onSignedOut={signOut}
          onClose={() => setMeetingNotesOpen(false)}
        />
      ) : null}
      {charterOpen && selected?.kind === 'group' ? (
        <TeamCharterDialog
          threadId={selected.id}
          groupTitle={selected.title}
          refreshTick={teamCharterTick}
          onSignedOut={signOut}
          onClose={() => setCharterOpen(false)}
        />
      ) : null}
      {llms && pickerFor && !modelsOpen && !connectorsOpen && !vaultOpen && !wikiOpen && !meetingNotesOpen ? (
        <BotModelPicker
          botId={pickerFor}
          botName={roster[pickerFor]?.name ?? pickerFor}
          state={llms}
          providers={providers}
          onSaved={(botId, llm) => setLlms((s) => (s ? { ...s, bots: { ...s.bots, [botId]: llm } } : s))}
          onManage={() => { setPickerFor(null); setModelsOpen(true) }}
          onSignedOut={signOut}
          onClose={() => setPickerFor(null)}
        />
      ) : null}
      {hiring ? (
        <div
          className="modal-scrim"
          onMouseDown={(e) => { hireScrimDown.current = e.target === e.currentTarget }}
          onClick={(e) => { if (e.target === e.currentTarget && hireScrimDown.current) setHiring(false); hireScrimDown.current = false }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label={t('app.hireTitle')} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title">{t('app.hireTitle')}</div>
              <button type="button" className="modal-close" onClick={() => setHiring(false)} aria-label={t('hire.cancel')} title={t('hire.cancel')}>
                <XIcon size={15} />
              </button>
            </div>
            <NewBotForm onCreate={(n, r) => void hire(n, r)} onCancel={() => setHiring(false)} error={hireError} />
          </div>
        </div>
      ) : null}
      {confirmDialog ? (
        <ConfirmDialog
          message={confirmDialog.message}
          confirmLabel={confirmDialog.confirmLabel}
          cancelLabel={t('confirm.cancel')}
          onConfirm={() => {
            const run = confirmDialog.run
            setConfirmDialog(null)
            run()
          }}
          onCancel={() => setConfirmDialog(null)}
        />
      ) : null}
    </div>
  )
}
