import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useT, type MessageKey, type T } from '../i18n'
import { blockReasonText, describeSchedule, desktopAxBlockCategoryText, desktopAxWhyText, errorText, sandboxMissingText } from '../i18n/describe'
import { ApiError } from '../api'
import type { ActionEntry, BackgroundTaskView, ComputerInfo, ComputerRoutine, DesktopAxRunningApp, DesktopAxView, RoutineAction, SpaceRole, WorkflowDraft, WorkflowTrace } from '../types'
import { untilLabel } from './ApprovalChip'
import { BG_STATUS_KEY, MAX_BG_STEER_CHARS, formatBgTaskError, normalizeSteerNote } from './BackgroundTaskChip'
import { CdpScreen } from './CdpScreen'
import { PauseIcon, PlayIcon, RotateCwIcon, XIcon } from './Icons'
import { WorkflowSection } from './WorkflowSection'

const formatCount = (n: number, t: T) => n.toLocaleString(t.locale ?? 'en-US')

/** 睡着的电脑要十几秒才醒：面板先打开，告诉人在等什么、等了多久，而不是按钮按下去毫无反应。 */
function Waking({ botName }: { botName: string }) {
  const t = useT()
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <div className="panel-loading" role="status">
      <span className="panel-spinner" aria-hidden="true" />
      <div className="panel-loading-title">{t('panel.waking', { name: botName })}</div>
      <div className="panel-loading-why">{t('panel.wakingWhy')}</div>
      {seconds >= 3 ? <div className="panel-loading-elapsed">{t('panel.seconds', { count: seconds })}</div> : null}
    </div>
  )
}

type PanelActions = {
  onRoutine?: (id: number, action: RoutineAction) => void
  /** 撤销一条「以后都放行」 */
  onRevokeRule?: (id: number) => void
  /** 从 MEMORY.md 删掉一条规矩（原句） */
  onForgetRule?: (rule: string) => void
  /** 本机模式：登录完了，把开在桌面上的浏览器窗口收回后台。失败就 reject，面板把原因摆出来 */
  onWindowDone?: () => void | Promise<void>
  /** 本机模式：开关命令行（开之前网关要实测沙箱，得几秒）。失败就 reject */
  onShell?: (enabled: boolean) => void | Promise<void>
  /** 本机模式：更新原生桌面无障碍控制开关或白名单。失败就 reject，面板把原因摆出来 */
  onDesktopAx?: (patch: { enabled?: boolean; allowedApps?: string[] }) => void | Promise<void>
  /** 本机模式：拉取当前运行中的原生桌面应用清单（含硬拦截分类） */
  onListDesktopAxApps?: (signal?: AbortSignal) => Promise<DesktopAxRunningApp[]>
  onWorkflowStartRecording?: (title: string, intent: string) => void | Promise<void>
  onWorkflowStopRecording?: () => void | Promise<void>
  onWorkflowCancelRecording?: () => void | Promise<void>
  onWorkflowUpdateDraft?: (draftId: string, trace: WorkflowTrace) => void | WorkflowDraft | Promise<void | WorkflowDraft>
  onWorkflowSaveDraft?: (draftId: string, trace: WorkflowTrace) => void | Promise<void>
  onWorkflowDiscardDraft?: (draftId: string) => void | Promise<void>
  onWorkflowDelete?: (workflowId: string) => void | Promise<void>
  onWorkflowRun?: (workflowId: string, bindings: Record<string, string>) => void | Promise<void>
  onWorkflowStopRun?: (runId: string) => void | Promise<void>
  /** 开关某个已连接外部账号对这位同事的访问授权 */
  onToggleConnector?: (connectorId: string, granted: boolean) => void | Promise<void>
  /** 设置这位同事对某个本机通讯渠道的读写授权 */
  onSetChannelAccess?: (channelId: string, access: 'none' | 'read' | 'send') => void | Promise<void>
  /** 开关某个已配置 MCP 服务对这位同事的访问授权 */
  onToggleMcpServer?: (serverId: string, granted: boolean) => void | Promise<void>
  /** 开关某条凭证库记录对这位同事的访问授权 */
  onToggleVaultItem?: (itemId: string, granted: boolean) => void | Promise<void>
  /** 设置这位同事对某个声明式空间的访问角色（null = 无权限） */
  onSetSpaceRole?: (spaceId: string, role: SpaceRole | null) => void | Promise<void>
  /** 向排队中或运行中的后台任务发送纠偏指令 */
  onSteerBackgroundTask?: (taskId: string, note: string) => void | Promise<void>
  /** 取消排队中或运行中的后台任务 */
  onCancelBackgroundTask?: (taskId: string) => void | Promise<void>
}

/** webhook 地址带着密钥：给一个「复制」，不把它整串摊在面板上 */
/** 复制到剪贴板；不让写剪贴板（非 https、权限）就弹框让人手动复制 */
function CopyButton({ label, value, what, aria }: { label: string; value: string; what: string; aria: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      window.prompt(t('panel.copyPrompt', { what }), value)
    }
  }
  return (
    <button className="panel-copy" onClick={() => void copy()} aria-label={aria}>
      {copied ? t('panel.copied') : label}
    </button>
  )
}

/**
 * 两种接法：普通调用方拿带密钥的整串地址；GitHub 这类发送方填不带密钥的地址，
 * 再把密钥填进它的 Secret，由它给每次请求签名。
 */
function CopyWebhook({ routine }: { routine: ComputerRoutine }) {
  const t = useT()
  if (!routine.webhook_path) return null
  const withKey = `${location.origin}${routine.webhook_path}`
  return (
    <span className="panel-copy-row">
      <CopyButton
        label={t('panel.copyWebhook')} value={withKey} what={t('panel.webhookAddress')}
        aria={t('panel.copyWebhookAria', { name: routine.name })}
      />
      {routine.webhook_secret ? (
        <CopyButton
          label={t('panel.forGithub')}
          value={`Payload URL: ${withKey.replace(/\?key=.*$/, '')}\nContent type: application/json\nSecret: ${routine.webhook_secret}`}
          what={t('panel.githubSettings')}
          aria={t('panel.copyGithubAria', { name: routine.name })}
        />
      ) : null}
    </span>
  )
}

/** 谁叫它开始的，用人话 */
const TRIGGER: Record<string, MessageKey> = {
  you: 'panel.trigger.you', group: 'panel.trigger.group', handoff: 'panel.trigger.handoff',
  approval: 'panel.trigger.approval', question: 'panel.trigger.question', routine: 'panel.trigger.routine',
  watch: 'panel.trigger.watch', prepare: 'panel.trigger.prepare', webhook: 'panel.trigger.webhook',
  background: 'panel.trigger.background', pipeline: 'panel.trigger.pipeline',
}

function PanelBackgroundTaskRow({
  task,
  onSteer,
  onCancel,
}: {
  task: BackgroundTaskView
  onSteer?: (taskId: string, note: string) => void | Promise<void>
  onCancel?: (taskId: string) => void | Promise<void>
}) {
  const t = useT()
  const inFlightRef = useRef(false)
  const activeTaskIdRef = useRef(task.id)
  activeTaskIdRef.current = task.id

  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'steer' | 'cancel' | null>(null)
  const [cancelPending, setCancelPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const active = task.status === 'queued' || task.status === 'running'
  const locked = busy !== null || cancelPending
  const statusKey = BG_STATUS_KEY[task.status] ?? 'bgTask.status.failed'

  useEffect(() => {
    if (!active) {
      inFlightRef.current = false
      setBusy(null)
      setCancelPending(false)
      setError(null)
    }
  }, [active])

  const handleSteer = async (e: FormEvent) => {
    e.preventDefault()
    if (inFlightRef.current || locked || !active) return
    const cleaned = normalizeSteerNote(note)
    if (!cleaned) {
      setError(t('bgTask.emptyNote'))
      return
    }
    if (cleaned.length > MAX_BG_STEER_CHARS) {
      setError(t('bgTask.noteTooLong', { max: MAX_BG_STEER_CHARS }))
      return
    }
    if (!onSteer) return
    const taskId = task.id
    inFlightRef.current = true
    setError(null)
    setBusy('steer')
    try {
      await onSteer(taskId, cleaned)
      if (activeTaskIdRef.current === taskId) {
        setNote('')
      }
    } catch (err: unknown) {
      if (activeTaskIdRef.current === taskId) {
        setError(formatBgTaskError(err, t, 'bgTask.steerFailed'))
      }
    } finally {
      if (activeTaskIdRef.current === taskId) {
        inFlightRef.current = false
        setBusy(null)
      }
    }
  }

  const handleCancel = async () => {
    if (inFlightRef.current || locked || !active || !onCancel) return
    const taskId = task.id
    inFlightRef.current = true
    setError(null)
    setBusy('cancel')
    try {
      await onCancel(taskId)
      if (activeTaskIdRef.current === taskId) {
        setCancelPending(true)
      }
    } catch (err: unknown) {
      if (activeTaskIdRef.current === taskId) {
        inFlightRef.current = false
        setBusy(null)
        setCancelPending(false)
        setError(formatBgTaskError(err, t, 'bgTask.cancelFailed'))
      }
    }
  }

  return (
    <div className={`panel-bg-task status-${task.status}`}>
      <div className="panel-bg-task-head">
        <span className={`bg-task-status ${task.status}`}>
          {task.status === 'running' ? <span className="bg-task-dot" aria-hidden="true" /> : null}
          {t(statusKey)}
        </span>
        {task.usesBrowser && active ? (
          <span className="bg-task-browser-tag">{t('bgTask.usingBrowser')}</span>
        ) : null}
        {task.stepCount > 0 ? (
          <span className="panel-bg-task-count">
            {task.stepCount === 1 ? t('bgTask.stepsOne') : t('bgTask.stepsMany', { count: task.stepCount })}
          </span>
        ) : null}
      </div>
      <div className="panel-bg-task-title">{task.title}</div>
      {task.lastStep ? <div className="panel-bg-task-step">{task.lastStep}</div> : null}
      {active ? (
        <>
          {error ? <div className="bg-task-error-alert" role="alert">{error}</div> : null}
          <div className="panel-bg-task-actions">
            <form className="panel-bg-task-steer" onSubmit={(e) => void handleSteer(e)}>
              <input
                type="text"
                className="bg-task-steer-input"
                value={note}
                placeholder={t('bgTask.steerPlaceholder')}
                aria-label={t('bgTask.steerPlaceholder')}
                disabled={locked || !onSteer}
                onChange={(e) => {
                  setNote(e.target.value)
                  if (error) setError(null)
                }}
              />
              <button
                type="submit"
                className="bg-task-steer-btn"
                disabled={locked || !onSteer}
              >
                {busy === 'steer' ? t('bgTask.steering') : t('bgTask.steerSend')}
              </button>
            </form>
            <button
              type="button"
              className="bg-task-cancel-btn"
              disabled={locked || !onCancel}
              onClick={() => void handleCancel()}
            >
              {busy === 'cancel' || cancelPending ? t('bgTask.cancelling') : t('bgTask.cancel')}
            </button>
          </div>
        </>
      ) : (
        <>
          {task.summary ? <div className="panel-bg-task-summary">{task.summary}</div> : null}
          {(task.status === 'failed' || task.status === 'cancelled') && task.error ? (
            <div className="panel-bg-task-error">{task.error}</div>
          ) : null}
        </>
      )}
    </div>
  )
}

function BackgroundTasksSection({
  tasks,
  onSteer,
  onCancel,
}: {
  tasks: BackgroundTaskView[]
  onSteer?: (taskId: string, note: string) => void | Promise<void>
  onCancel?: (taskId: string) => void | Promise<void>
}) {
  const t = useT()
  return (
    <div className={`panel-section${tasks.length === 0 ? ' panel-section-compact' : ''}`}>
      <div className="panel-section-title">{t('panel.backgroundTasks')}</div>
      {tasks.length === 0 ? (
        <div className="panel-empty">{t('panel.noBackgroundTasks')}</div>
      ) : (
        <div className="panel-bg-tasks">
          {tasks.map((task) => (
            <PanelBackgroundTaskRow
              key={task.id}
              task={task}
              {...(onSteer ? { onSteer } : {})}
              {...(onCancel ? { onCancel } : {})}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function actionTime(ts: number, t: T, now = new Date()): string {
  const at = new Date(ts)
  const time = at.toLocaleTimeString(t.locale, { hour: '2-digit', minute: '2-digit' })
  return at.toDateString() === now.toDateString()
    ? time
    : `${at.toLocaleDateString(t.locale, { month: 'short', day: 'numeric' })} ${time}`
}

function RecentActions({ actions }: { actions: ActionEntry[] }) {
  const t = useT()
  const trigger = (name: string) => { const key = TRIGGER[name]; return key ? t(key) : name }
  return (
    <div className={`panel-section${actions.length === 0 ? ' panel-section-compact' : ''}`}>
      <div className="panel-section-title">{t('panel.recent')}</div>
      {actions.length === 0 ? (
        <div className="panel-empty">{t('panel.recentEmpty')}</div>
      ) : (
        <ol className="panel-actions">
          {actions.map((a) => (
            <li key={a.id} className={a.ok === false ? 'failed' : undefined}>
              <span className="panel-action-mark">{a.ok === null ? '·' : a.ok ? '✓' : '✕'}</span>
              <span className="panel-action-text">
                <span className="panel-action-tool">{a.tool}</span> {a.summary}
              </span>
              <span className="panel-action-meta">{actionTime(a.created_at, t)} · {trigger(a.trigger)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function ComputerPanel({ info, botName, onClose, ...actions }: {
  /** null = 还在拉起这台电脑 */
  info: ComputerInfo | null
  botName: string
  onClose: () => void
} & PanelActions) {
  const t = useT()
  return (
    <aside className="computer-panel">
      <header className="panel-header">
        <span className="panel-title">{t('panel.title', { name: botName })}</span>
        <button type="button" className="panel-close" onClick={onClose} aria-label={t('panel.close')} title={t('panel.close')}>
          <XIcon size={15} />
        </button>
      </header>

      {!info ? <Waking botName={botName} /> : <PanelBody key={info.botId} info={info} botName={botName} {...actions} />}

      <div className="panel-foot">{t('panel.foot')}</div>
    </aside>
  )
}

type PanelBusy = 'shell' | 'window' | 'desktop-ax' | `connector:${string}` | `channel:${string}` | `mcp:${string}` | `vault:${string}` | `space:${string}`

// eslint-disable-next-line no-control-regex
const DESKTOP_AX_CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

const normalizeDesktopAppName = (raw: string): string =>
  raw
    .replace(/\r|\n|\t/g, ' ')
    .replace(DESKTOP_AX_CONTROL_CHARS_RE, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/(?:\.(?:app|exe))+$/i, '')
    .trim()

function LockGlyph() {
  return (
    <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  )
}

function DesktopAxSection({
  ax,
  busy,
  act,
  onDesktopAx,
  onListDesktopAxApps,
}: {
  ax: DesktopAxView
  busy: PanelBusy | null
  act: (what: PanelBusy, run: () => void | Promise<void>) => Promise<boolean>
  onDesktopAx?: (patch: { enabled?: boolean; allowedApps?: string[] }) => void | Promise<void>
  onListDesktopAxApps?: (signal?: AbortSignal) => Promise<DesktopAxRunningApp[]>
}) {
  const t = useT()
  const [draftApp, setDraftApp] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [loadingApps, setLoadingApps] = useState(false)
  const [runningApps, setRunningApps] = useState<DesktopAxRunningApp[]>([])
  const [pickerError, setPickerError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const loadRunningApps = async () => {
    if (!onListDesktopAxApps) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++reqSeqRef.current
    setLoadingApps(true)
    setPickerError(null)
    try {
      const apps = await onListDesktopAxApps(controller.signal)
      if (!mountedRef.current || seq !== reqSeqRef.current || controller.signal.aborted) return
      setRunningApps(apps)
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current || controller.signal.aborted) return
      setPickerError(err instanceof ApiError ? errorText(t, err) : err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoadingApps(false)
      }
    }
  }

  const togglePicker = () => {
    if (pickerOpen) {
      abortRef.current?.abort()
      setPickerOpen(false)
      setLoadingApps(false)
      setPickerError(null)
      return
    }
    setPickerOpen(true)
    void loadRunningApps()
  }

  const handleAddApp = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = draftApp.trim()
    if (!trimmed || !onDesktopAx || busy !== null) return
    const target = normalizeDesktopAppName(trimmed)
    if (target && ax.allowedApps.some((item) => normalizeDesktopAppName(item) === target)) {
      setDraftApp('')
      return
    }
    const ok = await act('desktop-ax', () => onDesktopAx({ allowedApps: [...ax.allowedApps, trimmed] }))
    if (ok && mountedRef.current) setDraftApp('')
  }

  const handleToggleRunningApp = (app: DesktopAxRunningApp, checked: boolean) => {
    if (app.blocked || !onDesktopAx || busy !== null) return
    const target = normalizeDesktopAppName(app.name)
    const next = checked
      ? (ax.allowedApps.some((item) => normalizeDesktopAppName(item) === target)
          ? ax.allowedApps
          : [...ax.allowedApps, app.name])
      : ax.allowedApps.filter((item) => normalizeDesktopAppName(item) !== target)
    void act('desktop-ax', () => onDesktopAx({ allowedApps: next }))
  }

  const showAllowlist = ax.available && (ax.enabled || ax.allowedApps.length > 0)

  return (
    <div className="panel-section panel-desktop-ax">
      <div className="panel-desktop-ax-head">
        <div className="panel-section-title">{t('panel.desktopAx.title')}</div>
        {ax.available && !ax.writeSupported ? (
          <span className="panel-desktop-ax-badge readonly">{t('panel.desktopAx.readOnlyBadge')}</span>
        ) : null}
      </div>

      <label className="panel-switch">
        <input
          type="checkbox"
          checked={ax.enabled}
          disabled={(!ax.available && !ax.enabled) || !onDesktopAx || busy !== null}
          onChange={(e) => {
            const next = e.target.checked
            void act('desktop-ax', () => onDesktopAx?.({ enabled: next }))
          }}
          aria-label={t('panel.desktopAx.toggleAria')}
        />
        <span>
          {t('panel.desktopAx.switchText')}
          {busy === 'desktop-ax' ? t('panel.desktopAx.updating') : ''}
        </span>
      </label>
      <div className="panel-desktop-ax-hint">{t('panel.desktopAx.safetyHint')}</div>

      {!ax.available ? (
        <div className="panel-desktop-ax-note warn">
          {desktopAxWhyText(t, ax.whyCode, t('panel.desktopAx.why.platform_unsupported'))}
        </div>
      ) : null}

      {ax.available && !ax.writeSupported ? (
        <div className="panel-desktop-ax-note readonly">
          {t('panel.desktopAx.readOnlyNote')}
        </div>
      ) : null}

      {ax.enabled && ax.focusState === 'active' && ax.activeApp ? (
        <div className="panel-desktop-ax-status active" role="status">
          <span className="panel-desktop-ax-dot" aria-hidden="true" />
          <span>{t('panel.desktopAx.focusActive', { app: ax.activeApp })}</span>
        </div>
      ) : null}

      {ax.enabled && ax.focusState === 'yielded' ? (
        <div className="panel-desktop-ax-status yielded" role="status">
          <span className="panel-desktop-ax-dot" aria-hidden="true" />
          <span>{t('panel.desktopAx.focusYielded')}</span>
        </div>
      ) : null}

      {showAllowlist ? (
        <div className="panel-desktop-ax-allowlist">
          <div className="panel-desktop-ax-subhead">{t('panel.desktopAx.allowedAppsLabel')}</div>

          {ax.allowedApps.length > 0 ? (
            <div className="panel-desktop-ax-chips">
              {ax.allowedApps.map((app) => (
                <span className="panel-desktop-ax-chip" key={app}>
                  <span className="panel-desktop-ax-chip-name">{app}</span>
                  {onDesktopAx ? (
                    <button
                      type="button"
                      className="panel-desktop-ax-chip-remove"
                      disabled={busy !== null}
                      aria-label={t('panel.desktopAx.removeAppAria', { app })}
                      title={t('panel.desktopAx.removeAppAria', { app })}
                      onClick={() => {
                        const next = ax.allowedApps.filter((item) => item !== app)
                        void act('desktop-ax', () => onDesktopAx({ allowedApps: next }))
                      }}
                    >
                      <XIcon size={11} />
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
          ) : (
            <div className="panel-desktop-ax-empty">{t('panel.desktopAx.allowedAppsEmpty')}</div>
          )}

          <form className="panel-desktop-ax-add" onSubmit={(e) => void handleAddApp(e)}>
            <input
              type="text"
              className="panel-desktop-ax-input"
              value={draftApp}
              placeholder={t('panel.desktopAx.addPlaceholder')}
              aria-label={t('panel.desktopAx.addAria')}
              disabled={!onDesktopAx || busy !== null}
              onChange={(e) => setDraftApp(e.target.value)}
            />
            <button
              type="submit"
              className="panel-copy"
              disabled={!onDesktopAx || busy !== null || !draftApp.trim()}
            >
              {t('panel.desktopAx.addButton')}
            </button>
          </form>

          {onListDesktopAxApps ? (
            <>
              <div className="panel-desktop-ax-picker-controls">
                <button
                  type="button"
                  className="panel-copy"
                  onClick={togglePicker}
                  aria-expanded={pickerOpen}
                >
                  {pickerOpen ? t('panel.desktopAx.hideRunning') : t('panel.desktopAx.pickRunning')}
                </button>
                {pickerOpen ? (
                  <button
                    type="button"
                    className="panel-copy"
                    disabled={loadingApps}
                    onClick={() => void loadRunningApps()}
                  >
                    {t('panel.desktopAx.refreshRunning')}
                  </button>
                ) : null}
              </div>

              {pickerOpen ? (
                <div className="panel-desktop-ax-picker">
                  {loadingApps ? (
                    <div className="panel-desktop-ax-picker-status">{t('panel.desktopAx.loadingRunning')}</div>
                  ) : pickerError ? (
                    <div className="panel-desktop-ax-picker-error" role="alert">{pickerError}</div>
                  ) : runningApps.length === 0 ? (
                    <div className="panel-desktop-ax-picker-status">{t('panel.desktopAx.runningEmpty')}</div>
                  ) : (
                    runningApps.map((app) => {
                      const norm = normalizeDesktopAppName(app.name)
                      const allowed = !app.blocked && ax.allowedApps.some((item) => normalizeDesktopAppName(item) === norm)
                      const categoryText = desktopAxBlockCategoryText(t, app.blockCategory)
                      return (
                        <label
                          className={`panel-desktop-ax-app${app.blocked ? ' blocked' : ''}`}
                          key={`${app.name}:${app.bundleId ?? ''}`}
                        >
                          <input
                            type="checkbox"
                            checked={allowed}
                            disabled={app.blocked || !onDesktopAx || busy !== null}
                            aria-label={app.name}
                            onChange={(e) => handleToggleRunningApp(app, e.target.checked)}
                          />
                          <span className="panel-desktop-ax-app-body">
                            <span className="panel-desktop-ax-app-name">{app.name}</span>
                            <span className="panel-desktop-ax-app-tags">
                              {app.frontmost ? (
                                <span className="panel-desktop-ax-badge frontmost">{t('panel.desktopAx.frontmostTag')}</span>
                              ) : null}
                              {app.blocked ? (
                                <span className="panel-desktop-ax-badge blocked">
                                  <LockGlyph />
                                  <span>
                                    {categoryText
                                      ? `${t('panel.desktopAx.blockedBadge')} · ${categoryText}`
                                      : t('panel.desktopAx.blockedBadge')}
                                  </span>
                                </span>
                              ) : null}
                            </span>
                          </span>
                        </label>
                      )
                    })
                  )}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function PanelBody({ info, botName, onRoutine, onRevokeRule, onForgetRule, onWindowDone, onShell, onDesktopAx, onListDesktopAxApps, onWorkflowStartRecording, onWorkflowStopRecording, onWorkflowCancelRecording, onWorkflowUpdateDraft, onWorkflowSaveDraft, onWorkflowDiscardDraft, onWorkflowDelete, onWorkflowRun, onWorkflowStopRun, onToggleConnector, onSetChannelAccess, onToggleMcpServer, onToggleVaultItem, onSetSpaceRole, onSteerBackgroundTask, onCancelBackgroundTask }: {
  info: ComputerInfo
  botName: string
} & PanelActions) {
  const t = useT()
  const rules = info.rules ?? []
  const memory = info.memory ?? []
  const skills = info.skills ?? []
  const connectors = info.connectors ?? []
  const channels = info.channels ?? []
  const mcpServers = info.mcpServers ?? []
  const vaultItems = info.vaultItems ?? []
  const spaces = info.spaces ?? []
  // 开关命令行、桌面无障碍、收回窗口、切连接器、通讯渠道、MCP、凭证库或空间授权都要等网关响应：期间锁住控件，失败把原因写在旁边，不用 alert
  const [busy, setBusy] = useState<PanelBusy | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const act = async (what: PanelBusy, run: () => void | Promise<void>): Promise<boolean> => {
    setBusy(what)
    setProblem(null)
    try {
      await run()
      return true
    } catch (err) {
      setProblem(err instanceof ApiError ? errorText(t, err) : err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      {info.screen?.kind === 'cdp' ? (
        <CdpScreen url={info.screen.url} title={t('panel.screen', { name: botName })} />
      ) : info.vncUrl ? (
        <iframe className="panel-screen" title={t('panel.screen', { name: botName })} src={info.vncUrl} />
      ) : (
        <div className="panel-offline">
          <div className="panel-offline-title">{t('panel.noScreen')}</div>
          <div className="panel-offline-why">
            {info.error ? errorText(t, { message: info.error, code: info.errorCode, params: info.errorParams }) : t('panel.noComputer')}
          </div>
        </div>
      )}
      {info.window ? (
        <div className="panel-window" role="status">
          <span>{t(info.workflowRecording ? 'panel.windowWorkflow' : 'panel.window')}</span>
          {onWindowDone && !info.workflowRecording ? (
            <button className="panel-copy" disabled={busy !== null} onClick={() => void act('window', onWindowDone)}>
              {busy === 'window' ? t('panel.windowClosing') : t('panel.windowDone')}
            </button>
          ) : null}
        </div>
      ) : null}
      {info.kind ? (
        <div className="panel-kind">
          {t(info.kind === 'local' ? 'panel.kindLocal' : 'panel.kindDocker')}
        </div>
      ) : null}
      {info.kind === 'local' && info.shell ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.commands')}</div>
          <label className="panel-switch">
            <input
              type="checkbox"
              checked={info.shell.enabled}
              disabled={!info.shell.available || !onShell || busy !== null}
              onChange={(e) => { const next = e.target.checked; void act('shell', () => onShell?.(next)) }}
              aria-label={t('panel.allowCommands')}
            />
            <span>
              {t('panel.shellText')}
              {info.shell.available
                ? t('panel.shellSafe')
                : t('panel.shellUnavailable', { why: sandboxMissingText(t, info.shell.whyCode, info.shell.why ?? t('panel.noSandbox')) })}
              {busy === 'shell' ? t('panel.checkingSandbox') : ''}
            </span>
          </label>
        </div>
      ) : null}
      {info.kind === 'local' && info.desktopAx ? (
        <DesktopAxSection
          key={`desktop-ax:${info.botId}`}
          ax={info.desktopAx}
          busy={busy}
          act={act}
          {...(onDesktopAx ? { onDesktopAx } : {})}
          {...(onListDesktopAxApps ? { onListDesktopAxApps } : {})}
        />
      ) : null}
      <WorkflowSection
        key={info.botId}
        info={info}
        onStartRecording={onWorkflowStartRecording}
        onStopRecording={onWorkflowStopRecording}
        onCancelRecording={onWorkflowCancelRecording}
        onUpdateDraft={onWorkflowUpdateDraft}
        onSaveDraft={onWorkflowSaveDraft}
        onDiscardDraft={onWorkflowDiscardDraft}
        onDeleteWorkflow={onWorkflowDelete}
        onRun={onWorkflowRun}
        onStopRun={onWorkflowStopRun}
      />
      {problem ? <div className="panel-problem" role="alert">{problem}</div> : null}

      {info.backgroundTasks !== undefined ? (
        <BackgroundTasksSection
          tasks={info.backgroundTasks}
          {...(onSteerBackgroundTask ? { onSteer: onSteerBackgroundTask } : {})}
          {...(onCancelBackgroundTask ? { onCancel: onCancelBackgroundTask } : {})}
        />
      ) : null}

      {connectors.length > 0 ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.connectors')}</div>
          <div className="panel-connectors-hint">{t('panel.connectorsHint')}</div>
          <div className="panel-connectors-list">
            {connectors.map((c) => {
              const label = c.accountLabel || c.name
              const appNote = c.accountLabel && c.accountLabel !== c.name ? c.name : null
              const statusNote = c.status !== 'active' ? t(`connectors.status.${c.status}` as MessageKey) : null
              return (
                <label className="panel-connector" key={c.id}>
                  <input
                    type="checkbox"
                    checked={c.granted}
                    disabled={!onToggleConnector || busy !== null}
                    aria-label={label}
                    onChange={(e) => {
                      const next = e.target.checked
                      void act(`connector:${c.id}`, () => onToggleConnector?.(c.id, next))
                    }}
                  />
                  <span className="panel-connector-body">
                    <span className="panel-connector-label">{label}</span>
                    {appNote || statusNote ? (
                      <span className="panel-connector-meta">
                        {appNote ? <span>{appNote}</span> : null}
                        {appNote && statusNote ? <span aria-hidden="true"> · </span> : null}
                        {statusNote ? <span className={`panel-connector-status ${c.status}`}>{statusNote}</span> : null}
                      </span>
                    ) : null}
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      ) : null}

      {channels.length > 0 ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.channels')}</div>
          <div className="panel-connectors-hint">{t('panel.channelsHint')}</div>
          <div className="panel-connectors-list">
            {channels.map((ch) => {
              const level: 'none' | 'read' | 'send' = ch.canSend ? 'send' : ch.canRead ? 'read' : 'none'
              const revokeOnly = ch.kind === 'whatsapp' && ch.status !== 'connected'
              return (
                <div className="panel-space-row" key={ch.id}>
                  <span className="panel-connector-body">
                    <span className="panel-connector-label">{ch.label}</span>
                    <span className="panel-connector-meta">
                      <span>{t(`channels.status.${ch.status}` as MessageKey)}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{t('channels.allowlistTitle', { count: ch.allowlistCount })}</span>
                    </span>
                  </span>
                  <select
                    className="panel-space-select"
                    aria-label={ch.label}
                    value={level}
                    disabled={!onSetChannelAccess || busy !== null || (revokeOnly && level === 'none')}
                    onChange={(e) => {
                      const next = e.target.value as 'none' | 'read' | 'send'
                      if (revokeOnly && next !== 'none') return
                      void act(`channel:${ch.id}`, () => onSetChannelAccess?.(ch.id, next))
                    }}
                  >
                    <option value="none">{t('channels.access.none')}</option>
                    <option value="read" disabled={revokeOnly}>{t('channels.access.read')}</option>
                    <option value="send" disabled={revokeOnly}>{t('channels.access.send')}</option>
                  </select>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {mcpServers.length > 0 ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.mcpServers')}</div>
          <div className="panel-connectors-hint">{t('panel.mcpServersHint')}</div>
          <div className="panel-connectors-list">
            {mcpServers.map((s) => {
              const transportLabel = s.transport === 'stdio' ? 'stdio' : 'HTTP'
              const toolsLabel = t('panel.mcpToolsCount', { count: s.toolCount })
              const statusKey = !s.enabled ? 'paused' : s.status
              const statusNote = statusKey !== 'connected' ? t(`mcp.status.${statusKey}` as MessageKey) : null
              return (
                <label className="panel-connector" key={s.id}>
                  <input
                    type="checkbox"
                    checked={s.granted}
                    disabled={!onToggleMcpServer || busy !== null}
                    aria-label={s.name}
                    onChange={(e) => {
                      const next = e.target.checked
                      void act(`mcp:${s.id}`, () => onToggleMcpServer?.(s.id, next))
                    }}
                  />
                  <span className="panel-connector-body">
                    <span className="panel-connector-label">{s.name}</span>
                    <span className="panel-connector-meta">
                      <span>{transportLabel}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{toolsLabel}</span>
                      {statusNote ? <span aria-hidden="true"> · </span> : null}
                      {statusNote ? <span className={`panel-connector-status mcp-${statusKey}`}>{statusNote}</span> : null}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      ) : null}

      {vaultItems.length > 0 ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.vaultItems')}</div>
          <div className="panel-connectors-hint">{t('panel.vaultItemsHint')}</div>
          <div className="panel-connectors-list">
            {vaultItems.map((v) => (
              <label className="panel-connector" key={v.id}>
                <input
                  type="checkbox"
                  checked={v.granted}
                  disabled={!onToggleVaultItem || busy !== null}
                  aria-label={v.name}
                  onChange={(e) => {
                    const next = e.target.checked
                    void act(`vault:${v.id}`, () => onToggleVaultItem?.(v.id, next))
                  }}
                />
                <span className="panel-connector-body">
                  <span className="panel-connector-label">{v.name}</span>
                  <span className="panel-connector-meta">
                    <span>{t(`vault.kind.${v.kind}` as MessageKey)}</span>
                    {v.allowedDomains.length ? (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>{v.allowedDomains.join(', ')}</span>
                      </>
                    ) : null}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
      ) : null}

      {spaces.length > 0 ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.spaces')}</div>
          <div className="panel-connectors-hint">{t('panel.spacesHint')}</div>
          <div className="panel-connectors-list">
            {spaces.map((sp) => (
              <div className="panel-space-row" key={sp.id}>
                <span className="panel-space-label">
                  <span>{sp.icon}</span>
                  <span>{sp.title}</span>
                </span>
                <select
                  className="panel-space-select"
                  aria-label={sp.title}
                  value={sp.role ?? ''}
                  disabled={!onSetSpaceRole || busy !== null}
                  onChange={(e) => {
                    const next = e.target.value ? (e.target.value as SpaceRole) : null
                    void act(`space:${sp.id}`, () => onSetSpaceRole?.(sp.id, next))
                  }}
                >
                  <option value="">{t('spaces.role.none')}</option>
                  <option value="viewer">{t('spaces.role.viewer')}</option>
                  <option value="editor">{t('spaces.role.editor')}</option>
                </select>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className={`panel-section${info.routines.length === 0 ? ' panel-section-compact' : ''}`}>
        <div className="panel-section-title">{t('panel.routines')}</div>
        {info.routines.length === 0 ? (
          <div className="panel-empty">{t('panel.noRoutines')}</div>
        ) : (
          info.routines.map((r) => {
            const paused = r.enabled === 0
            return (
              <div className={`panel-routine${paused ? ' paused' : ''}`} key={r.id}>
                <div className="panel-routine-text">
                  <span className="panel-routine-name">{r.name}</span>
                  <span className="panel-routine-when">
                    {t.lang === 'en' ? r.human : describeSchedule(t, r.cron, Boolean(r.webhook_path))}
                    {r.mode === 'watch' ? <span className="panel-routine-tag">{t('panel.watchTag')}</span> : null}
                    {r.mode === 'prepare' ? <span className="panel-routine-tag prepare">{t('panel.prepareTag')}</span> : null}
                    {paused ? <span className="panel-routine-paused">{t('panel.paused')}</span> : null}
                  </span>
                  <CopyWebhook routine={r} />
                </div>
                {onRoutine ? (
                  <div className="panel-routine-actions">
                    <button type="button" onClick={() => onRoutine(r.id, 'run')} aria-label={t('panel.runNowAria', { name: r.name })} title={t('panel.runNow')}>
                      <PlayIcon size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRoutine(r.id, paused ? 'resume' : 'pause')}
                      aria-label={t(paused ? 'panel.resumeAria' : 'panel.pauseAria', { name: r.name })}
                      title={t(paused ? 'panel.resume' : 'panel.pause')}
                    >
                      {paused ? <RotateCwIcon size={12} /> : <PauseIcon size={11} />}
                    </button>
                    <button type="button" onClick={() => onRoutine(r.id, 'delete')} aria-label={t('panel.deleteAria', { name: r.name })} title={t('panel.delete')}>
                      <XIcon size={12} />
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      <div className={`panel-section${rules.length === 0 ? ' panel-section-compact' : ''}`}>
        <div className="panel-section-title">{t('panel.allowed')}</div>
        {rules.length === 0 ? (
          <div className="panel-empty">{t('panel.allowedEmpty')}</div>
        ) : (
          rules.map((rule) => (
            <div className={`panel-rule${rule.applies === false ? ' inert' : ''}`} key={rule.id}>
              <div className="panel-routine-text">
                <span className="panel-rule-scope">{rule.kind} → {rule.target}</span>
                <span className="panel-routine-when">
                  {rule.applies === false
                    ? t('panel.noLongerApplies', { why: blockReasonText(t, rule.whyNotReason, rule.whyNot ?? t('panel.notOneDestination')) })
                    : untilLabel(rule.expiresAt, t)}
                </span>
              </div>
              {onRevokeRule ? (
                <div className="panel-routine-actions">
                  <button
                    type="button"
                    onClick={() => onRevokeRule(rule.id)}
                    aria-label={t('panel.revokeAria', { kind: rule.kind, target: rule.target })}
                    title={t('panel.revokeTitle')}
                  >
                    <XIcon size={12} />
                  </button>
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>

      <div className={`panel-section${memory.length === 0 ? ' panel-section-compact' : ''}`}>
        <div className="panel-section-title">{t('panel.standing')}</div>
        {memory.length === 0 ? (
          <div className="panel-empty">{t('panel.standingEmpty')}</div>
        ) : (
          memory.map((rule) => (
            <div className="panel-rule" key={rule}>
              <span className="panel-memory-rule">{rule}</span>
              {onForgetRule ? (
                <div className="panel-routine-actions">
                  <button type="button" onClick={() => onForgetRule(rule)} aria-label={t('panel.forgetAria', { rule })} title={t('panel.forgetTitle')}>
                    <XIcon size={12} />
                  </button>
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>

      {skills.length ? (
        <div className="panel-section">
          <div className="panel-section-title">{t('panel.skills')}</div>
          {skills.map((s) => (
            <div className="panel-rule" key={s.name}>
              <div className="panel-routine-text">
                <span>
                  <span className="panel-rule-scope">{s.name}</span>
                  <span className={s.builtin ? 'panel-routine-tag' : 'panel-routine-tag prepare'}>
                    {t(s.builtin ? 'panel.skillBuiltin' : 'panel.skillCustom')}
                  </span>
                </span>
                {s.description ? <span className="panel-skill-why">{s.description}</span> : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {info.actions ? <RecentActions actions={info.actions} /> : null}

      {info.usage ? (() => {
        const budget = info.usage.budget ?? 0
        const pct = budget > 0 ? Math.min(100, Math.round((info.usage.today.total / budget) * 100)) : 0
        const tone = pct >= 100 ? ' over' : pct >= 80 ? ' warn' : ''
        return (
          <div className="panel-section">
            <div className="panel-section-title">{t('panel.usage')}</div>
            <div className="panel-usage">
              {t('panel.tokens', { count: formatCount(info.usage.today.total, t) })}
              {info.usage.budget ? t('panel.ofBudget', { budget: formatCount(info.usage.budget, t) }) : ''}
            </div>
            {budget > 0 ? (
              <div className="panel-usage-bar" aria-hidden="true">
                <div className={`panel-usage-fill${tone}`} style={{ width: `${pct}%` }} />
              </div>
            ) : null}
          </div>
        )
      })() : null}
    </>
  )
}
