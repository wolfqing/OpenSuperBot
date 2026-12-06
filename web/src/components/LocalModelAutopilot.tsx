import { useEffect, useRef, useState } from 'react'
import { ApiError, SignedOut, fetchHardwareAutopilot } from '../api'
import { useT, type MessageKey, type T } from '../i18n'
import type { HardwareAutopilotReport, HardwareSummary, RecommendedLocalModel } from '../types'

const MAX_OTHER_INSTALLED = 8
const BASE_URL_DEBOUNCE_MS = 300
const COPIED_RESET_MS = 2_000

export type LocalModelAutopilotProps = {
  mode: 'wizard' | 'compact'
  baseURL?: string
  selectedModel?: string
  disabled?: boolean
  selectionDisabled?: boolean
  initialReport?: HardwareAutopilotReport | null
  initialBaseURL?: string
  onReport?: (report: HardwareAutopilotReport | null) => void
  onSelectModel?: (modelId: string, vision?: boolean) => void
  onSignedOut?: () => void
}

function formatGiB(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '')
}

/** 紧凑的本机硬件摘要文案，供 Autopilot 卡片与设置页复用 */
export function formatHardwareSpec(hardware: HardwareSummary, t: T): string {
  const ram = formatGiB(hardware.totalRamGiB)
  if (hardware.memoryKind === 'unified') {
    const chip = hardware.gpus[0]?.name?.trim() || hardware.cpuModel.trim() || 'Apple Silicon'
    return t('autopilot.hw.unified', { chip, ram })
  }
  if (hardware.memoryKind === 'discrete_gpu' && hardware.gpus.length > 0) {
    const gpu = hardware.gpus[0]!.name.trim() || 'GPU'
    const totalVram = hardware.effectiveVramGiB ?? hardware.gpus.reduce((sum, g) => sum + (g.vramGiB ?? 0), 0)
    const vram = formatGiB(totalVram)
    if (hardware.gpus.length > 1) {
      return t('autopilot.hw.discreteMulti', { gpu, count: hardware.gpus.length, vram })
    }
    return t('autopilot.hw.discrete', { gpu, vram })
  }
  const cpu = hardware.cpuModel.trim() || t('autopilot.hw.cpuFallback')
  return t('autopilot.hw.cpuOnly', { cpu, ram })
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError')
    || (err instanceof Error && err.name === 'AbortError')
}

export function LocalModelAutopilot({
  mode,
  baseURL,
  selectedModel,
  disabled = false,
  selectionDisabled = false,
  initialReport,
  initialBaseURL,
  onReport,
  onSelectModel,
  onSignedOut,
}: LocalModelAutopilotProps) {
  const t = useT()
  const trimmedBaseURL = baseURL?.trim() ?? ''
  const hasWarmInitial = Boolean(initialReport) && (initialBaseURL?.trim() ?? '') === trimmedBaseURL
  const warmInitialReport = hasWarmInitial ? (initialReport ?? null) : null

  const [report, setReport] = useState<HardwareAutopilotReport | null>(warmInitialReport)
  const [loading, setLoading] = useState(!hasWarmInitial)
  const [refreshing, setRefreshing] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [error, setError] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [manualPullId, setManualPullId] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const unsupportedRef = useRef(false)
  const reportRef = useRef<HardwareAutopilotReport | null>(warmInitialReport)
  const lastBaseURLRef = useRef<string | undefined>(hasWarmInitial ? trimmedBaseURL : undefined)
  const warmInitialUrlRef = useRef<string | null>(hasWarmInitial ? trimmedBaseURL : null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onReportRef = useRef(onReport)
  const onSignedOutRef = useRef(onSignedOut)

  reportRef.current = report
  onReportRef.current = onReport
  onSignedOutRef.current = onSignedOut

  const runFetch = (url: string, refresh: boolean) => {
    warmInitialUrlRef.current = null
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeqRef.current
    setError(false)
    if (refresh) {
      setRefreshing(true)
    } else if (reportRef.current === null) {
      setLoading(true)
    } else {
      setRefreshing(true)
    }

    void fetchHardwareAutopilot({
      ...(url ? { baseURL: url } : {}),
      ...(refresh ? { refresh: true } : {}),
      signal: controller.signal,
    })
      .then((next) => {
        if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return
        unsupportedRef.current = false
        setUnsupported(false)
        setError(false)
        setReport(next)
        onReportRef.current?.(next)
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) return
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        if (err instanceof SignedOut) {
          onSignedOutRef.current?.()
          return
        }
        if (err instanceof ApiError && err.status === 404) {
          unsupportedRef.current = true
          setUnsupported(true)
          setReport(null)
          onReportRef.current?.(null)
          return
        }
        setError(true)
        setReport(null)
        onReportRef.current?.(null)
      })
      .finally(() => {
        if (abortRef.current === controller) abortRef.current = null
        if (!mountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) return
        setLoading(false)
        setRefreshing(false)
      })
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (unsupportedRef.current) return
    if (warmInitialUrlRef.current !== null && trimmedBaseURL === warmInitialUrlRef.current) {
      lastBaseURLRef.current = trimmedBaseURL
      return
    }
    warmInitialUrlRef.current = null
    const isInitial = lastBaseURLRef.current === undefined || lastBaseURLRef.current === trimmedBaseURL
    lastBaseURLRef.current = trimmedBaseURL
    if (isInitial) {
      runFetch(trimmedBaseURL, false)
      return () => {
        abortRef.current?.abort()
        abortRef.current = null
      }
    }
    const timer = setTimeout(() => {
      if (mountedRef.current && !unsupportedRef.current) {
        runFetch(trimmedBaseURL, false)
      }
    }, BASE_URL_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [trimmedBaseURL])

  const copyPullCommand = async (model: RecommendedLocalModel) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(model.pullCommand)
      if (!mountedRef.current) return
      setManualPullId(null)
      setCopiedId(model.id)
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        if (mountedRef.current) {
          setCopiedId((curr) => (curr === model.id ? null : curr))
        }
      }, COPIED_RESET_MS)
    } catch {
      if (!mountedRef.current) return
      setCopiedId(null)
      setManualPullId(model.id)
    }
  }

  if (unsupported) return null

  const normalizedSelected = selectedModel?.trim().toLowerCase() ?? ''

  if (loading && !report && !error) {
    return (
      <section className={`autopilot-card${mode === 'compact' ? ' compact' : ''}`} aria-live="polite">
        <div className="autopilot-loading">{t('autopilot.loading')}</div>
      </section>
    )
  }

  if (error && !report) {
    return (
      <section className={`autopilot-card${mode === 'compact' ? ' compact' : ''}`} aria-live="polite">
        <div className="autopilot-error" role="status">
          <span>{t('autopilot.error')}</span>
          <button
            type="button"
            className="autopilot-btn subtle"
            disabled={disabled || loading || refreshing}
            onClick={() => runFetch(trimmedBaseURL, true)}
          >
            {t('autopilot.retry')}
          </button>
        </div>
      </section>
    )
  }

  if (!report) return null

  const tierLabel = t(`autopilot.tier.${report.recommendation.tier}` as MessageKey) || report.recommendation.tier
  const hwSpec = formatHardwareSpec(report.hardware, t)

  const matchedInstalled = new Set<string>()
  for (const rec of report.recommendation.models) {
    matchedInstalled.add(rec.id.toLowerCase())
    if (rec.installedName) matchedInstalled.add(rec.installedName.toLowerCase())
  }
  const otherInstalled = report.ollama.installedModels.filter(
    (m) => !matchedInstalled.has(m.name.toLowerCase()),
  )
  const visibleOther = otherInstalled.slice(0, MAX_OTHER_INSTALLED)
  const extraOtherCount = Math.max(0, otherInstalled.length - visibleOther.length)

  return (
    <section
      className={`autopilot-card${mode === 'compact' ? ' compact' : ''}`}
      aria-label={t('autopilot.title')}
    >
      <div className="autopilot-head">
        <div className="autopilot-head-main">
          <div className="autopilot-title-row">
            <span className="autopilot-title">{t('autopilot.title')}</span>
            <span className={`autopilot-tier tier-${report.recommendation.tier}`}>{tierLabel}</span>
          </div>
          <div className="autopilot-spec">{hwSpec}</div>
        </div>
        <button
          type="button"
          className="autopilot-btn subtle autopilot-refresh"
          disabled={disabled || loading || refreshing}
          onClick={() => runFetch(trimmedBaseURL, true)}
        >
          {refreshing ? t('autopilot.refreshing') : t('autopilot.refresh')}
        </button>
      </div>

      {report.ollama.status === 'running' ? (
        <div className="autopilot-status ok" role="status">
          <span className="autopilot-status-dot" aria-hidden="true" />
          <span>
            {report.ollama.version
              ? t('autopilot.ollama.runningVersion', {
                  version: report.ollama.version,
                  count: report.ollama.installedModels.length,
                })
              : t('autopilot.ollama.running', { count: report.ollama.installedModels.length })}
          </span>
        </div>
      ) : report.ollama.status === 'remote_skipped' ? (
        <div className="autopilot-status info" role="status">
          <span className="autopilot-status-dot" aria-hidden="true" />
          <span>{t('autopilot.ollama.remoteSkipped')}</span>
        </div>
      ) : (
        <div className="autopilot-status warn" role="status">
          <span className="autopilot-status-dot" aria-hidden="true" />
          <span>{t('autopilot.ollama.unreachable')}</span>
        </div>
      )}

      {report.ollama.status === 'running' && report.ollama.versionWarning === 'upgrade_for_vision_tools' ? (
        <div className="autopilot-warning" role="note">
          {t('autopilot.ollama.versionWarning', { version: report.ollama.version ?? '< 0.12.7' })}
        </div>
      ) : null}

      {report.recommendation.preferCloud ? (
        <div className="autopilot-cloud-note" role="note">
          {t('autopilot.preferCloud')}
        </div>
      ) : null}

      {mode === 'wizard' && report.ollama.status !== 'remote_skipped' && report.recommendation.recommendedConcurrency > 1 ? (
        <div className="autopilot-meta-line">
          {t('autopilot.concurrencyHint', { count: report.recommendation.recommendedConcurrency })}
        </div>
      ) : null}

      <div className="autopilot-models">
        {report.recommendation.models.map((m) => {
          const targetId = m.installed && m.installedName ? m.installedName : m.id
          const isSelected = normalizedSelected !== '' && normalizedSelected === targetId.toLowerCase()
          const roleLabel = t(`autopilot.role.${m.role}` as MessageKey) || m.role
          const reasonLabel = t(`autopilot.reason.${m.reasonCode}` as MessageKey) || m.reasonCode
          const isCopied = copiedId === m.id
          const showManualPull = manualPullId === m.id

          return (
            <div key={m.id} className={`autopilot-model-row${isSelected ? ' selected' : ''}`}>
              <div className="autopilot-model-main">
                <div className="autopilot-model-info">
                  <div className="autopilot-model-top">
                    <code className="autopilot-model-id">{targetId}</code>
                    <span className={`autopilot-pill ${m.role === 'vision' ? 'vision' : 'role'}`}>{roleLabel}</span>
                    {m.vision && m.role !== 'vision' ? <span className="autopilot-pill vision">{t('autopilot.badge.vision')}</span> : null}
                    {m.installed ? <span className="autopilot-pill installed">{t('autopilot.badge.installed')}</span> : null}
                    <span className="autopilot-size">{t('autopilot.sizeApprox', { size: formatGiB(m.approxSizeGiB) })}</span>
                  </div>
                  <div className="autopilot-model-reason">{reasonLabel}</div>
                </div>
                <div className="autopilot-model-actions">
                  <button
                    type="button"
                    className={`autopilot-btn${isSelected ? ' selected' : m.installed ? ' primary' : ''}`}
                    aria-pressed={isSelected}
                    disabled={disabled || selectionDisabled}
                    onClick={() => {
                      if (disabled || selectionDisabled) return
                      onSelectModel?.(targetId, m.vision)
                    }}
                  >
                    {isSelected ? t('autopilot.selected') : t('autopilot.useModel')}
                  </button>
                  {!m.installed ? (
                    <button
                      type="button"
                      className="autopilot-btn subtle"
                      disabled={disabled}
                      onClick={() => void copyPullCommand(m)}
                    >
                      {isCopied ? t('autopilot.copied') : t('autopilot.copyPull')}
                    </button>
                  ) : null}
                </div>
              </div>
              {showManualPull ? (
                <div className="autopilot-pull-fallback">
                  <span>{t('autopilot.manualPullHint')}</span>
                  <code>{m.pullCommand}</code>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {visibleOther.length > 0 ? (
        <div className="autopilot-other">
          <div className="autopilot-other-label">{t('autopilot.otherInstalled')}</div>
          <div className="autopilot-chips">
            {visibleOther.map((m) => {
              const isSelected = normalizedSelected !== '' && normalizedSelected === m.name.toLowerCase()
              return (
                <button
                  key={m.name}
                  type="button"
                  className={`autopilot-chip${isSelected ? ' selected' : ''}`}
                  aria-pressed={isSelected}
                  disabled={disabled || selectionDisabled}
                  onClick={() => {
                    if (disabled || selectionDisabled) return
                    onSelectModel?.(m.name, undefined)
                  }}
                >
                  {m.name}
                </button>
              )
            })}
            {extraOtherCount > 0 ? (
              <span className="autopilot-other-more">{t('autopilot.otherMore', { count: extraOtherCount })}</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}
