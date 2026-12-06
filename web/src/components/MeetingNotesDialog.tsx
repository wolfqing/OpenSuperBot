import { useCallback, useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  ApiError,
  SignedOut,
  commitMeetingNotes,
  fetchMeetingCapabilities,
  saveMeetingSttConfig,
  summarizeMeeting,
  transcribeMeeting,
} from '../api'
import { fileToBase64, humanSize } from '../attachments'
import { useT, type MessageKey, type T } from '../i18n'
import { en } from '../i18n/en'
import { errorText } from '../i18n/describe'
import type {
  MeetingCapabilities,
  MeetingCommitResult,
  MeetingSummaryDraft,
  MeetingTranscribeRequest,
} from '../types'
import { useEscape } from './ConfirmDialog'
import { ChevronRightIcon, MicIcon, PauseIcon, PlayIcon, PlusIcon, SquareIcon, XIcon } from './Icons'

type InputMode = 'record' | 'file' | 'paste'
type WizardStep = 'capture' | 'review' | 'done'
type RecordingState = 'idle' | 'recording' | 'paused'
type LanguageChoice = 'auto' | 'zh' | 'en' | 'ja'

type RecordedAudio = {
  blob: Blob
  url: string | null
  filename: string
  mimeType: string
  size: number
}

type SelectedFile =
  | { kind: 'audio'; file: File; filename: string; mimeType: string; size: number }
  | { kind: 'text'; file: File; format: 'txt' | 'srt' | 'vtt'; text: string; filename: string; size: number }

type EditableTodo = {
  id: string
  selected: boolean
  title: string
  detail: string
  ownerBotId: string
  duplicateOfExisting: boolean
}

const DEFAULT_MAX_AUDIO_BYTES = 20 * 1024 * 1024
const MAX_MEETING_TODOS = 10
const MAX_TODO_TITLE_CHARS = 140
const ACCEPT_FILES = '.webm,.wav,.mp3,.m4a,.mp4,.ogg,.flac,.txt,.srt,.vtt,audio/*,text/plain'
const AUDIO_EXTS = new Set(['webm', 'wav', 'mp3', 'm4a', 'mp4', 'ogg', 'flac'])
const TEXT_EXTS = new Set(['txt', 'srt', 'vtt'])

const knownMeetingError = (code: string | undefined): MessageKey | null => {
  if (!code) return null
  const key = `meetings.error.${code}`
  return Object.hasOwn(en, key) ? (key as MessageKey) : null
}

function meetingErrorMessage(t: T, err: unknown, fallbackKey?: MessageKey): string {
  if (err instanceof ApiError) {
    const key = knownMeetingError(err.code)
    if (key) return t(key)
    const mapped = errorText(t, err)
    if (mapped) return mapped
  }
  if (err instanceof Error && err.message) return err.message
  return fallbackKey ? t(fallbackKey) : String(err)
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException && err.name === 'AbortError')
    || (err instanceof Error && err.name === 'AbortError')
}

function todayDateString(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return ''
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime
    } catch {
      // ignore
    }
  }
  return ''
}

function extensionForMime(mime: string): string {
  const lower = mime.toLowerCase()
  if (lower.includes('ogg')) return 'ogg'
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a'
  if (lower.includes('wav')) return 'wav'
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3'
  if (lower.includes('flac')) return 'flac'
  return 'webm'
}

function detectFileExtension(name: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(name.trim())
  return match?.[1]?.toLowerCase() ?? ''
}

function detectPastedFormat(text: string): 'txt' | 'srt' | 'vtt' {
  const trimmed = text.trimStart()
  if (/^WEBVTT(?:\s|$)/i.test(trimmed)) return 'vtt'
  if (/\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/.test(trimmed)) return 'srt'
  return 'txt'
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('could not read file'))
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.readAsText(file)
  })
}

function parseCommaList(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，]/)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(Boolean)
}

function matchOwnerBotId(
  ownerHint: string,
  roster: Record<string, { name: string; emoji?: string }>,
): string {
  const norm = ownerHint.trim().replace(/^@/, '').toLowerCase()
  if (!norm) return ''
  for (const [id, info] of Object.entries(roster)) {
    if (id.toLowerCase() === norm || info.name.trim().toLowerCase() === norm) {
      return id
    }
  }
  return ''
}

function defaultEngineForCapabilities(caps: MeetingCapabilities): string {
  if (caps.stt.configured) return 'stt'
  const defConn = caps.reusableConnections.find((c) => c.isDefault) ?? caps.reusableConnections[0]
  if (defConn) return `conn:${defConn.id}`
  if (caps.localCli.available) return 'local_cli'
  return 'stt'
}

export function MeetingNotesDialog({
  roster,
  onOpenWikiPage,
  onCommitted,
  onSignedOut,
  onClose,
}: {
  roster: Record<string, { name: string; emoji?: string }>
  onOpenWikiPage?: (pageId: string) => void
  onCommitted?: (result: MeetingCommitResult) => void
  onSignedOut?: () => void
  onClose: () => void
}) {
  const t = useT()
  const fileInputId = useId()
  const tRef = useRef(t)
  tRef.current = t
  const onSignedOutRef = useRef(onSignedOut)
  onSignedOutRef.current = onSignedOut

  const [capabilities, setCapabilities] = useState<MeetingCapabilities | null>(null)
  const [loadingCaps, setLoadingCaps] = useState(true)
  const [unsupported, setUnsupported] = useState(false)
  const [capsError, setCapsError] = useState<string | null>(null)

  const [step, setStep] = useState<WizardStep>('capture')
  const [inputMode, setInputMode] = useState<InputMode>('record')

  // Step 1: recording state
  const [recordingState, setRecordingState] = useState<RecordingState>('idle')
  const [startingMic, setStartingMic] = useState(false)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [recordedAudio, setRecordedAudio] = useState<RecordedAudio | null>(null)

  // Step 1: file & paste state
  const [selectedFile, setSelectedFile] = useState<SelectedFile | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [pastedText, setPastedText] = useState('')
  const [titleHint, setTitleHint] = useState('')
  const [language, setLanguage] = useState<LanguageChoice>('auto')

  // Step 1: transcription engine & collapsible STT config
  const [engineChoice, setEngineChoice] = useState<string>('stt')
  const [sttConfigOpen, setSttConfigOpen] = useState(false)
  const [sttBaseURL, setSttBaseURL] = useState('')
  const [sttModel, setSttModel] = useState('whisper-1')
  const [sttApiKey, setSttApiKey] = useState('')
  const [savingSttConfig, setSavingSttConfig] = useState(false)
  const [sttConfigError, setSttConfigError] = useState<string | null>(null)
  const [sttConfigSaved, setSttConfigSaved] = useState(false)

  // Step 1: transcript preview & async status
  const [cleanedTranscript, setCleanedTranscript] = useState('')
  const [transcriptTruncated, setTranscriptTruncated] = useState(false)
  const [busyPhase, setBusyPhase] = useState<'transcribing' | 'summarizing' | 'committing' | null>(null)
  const [stepError, setStepError] = useState<string | null>(null)

  // Step 2: editable review form
  const [draftTitle, setDraftTitle] = useState('')
  const [draftDate, setDraftDate] = useState(todayDateString)
  const [draftSummary, setDraftSummary] = useState('')
  const [draftParticipants, setDraftParticipants] = useState('')
  const [draftTags, setDraftTags] = useState('')
  const [draftKeyPoints, setDraftKeyPoints] = useState('')
  const [draftDecisions, setDraftDecisions] = useState('')
  const [draftOpenItems, setDraftOpenItems] = useState('')
  const [includeTranscript, setIncludeTranscript] = useState(true)
  const [draftTranscript, setDraftTranscript] = useState('')
  const [hasTranscriptSection, setHasTranscriptSection] = useState(false)
  const [draftTodos, setDraftTodos] = useState<EditableTodo[]>([])

  // Step 3: committed result
  const [commitResult, setCommitResult] = useState<MeetingCommitResult | null>(null)

  // Lifecycle & media hygiene refs
  const mountedRef = useRef(true)
  const stepRef = useRef<WizardStep>(step)
  stepRef.current = step
  const inputModeRef = useRef<InputMode>(inputMode)
  inputModeRef.current = inputMode
  const recordingStateRef = useRef<RecordingState>(recordingState)
  recordingStateRef.current = recordingState
  const startingMicRef = useRef(false)
  const recordAttemptRef = useRef(0)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const activeStopStreamRef = useRef<(() => void) | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const audioUrlRef = useRef<string | null>(null)
  const requestAbortRef = useRef<AbortController | null>(null)
  const capsAbortRef = useRef<AbortController | null>(null)
  const todoSeqRef = useRef(0)
  const scrimDown = useRef(false)

  const canRecordMic = typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof MediaRecorder !== 'undefined'

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearInterval(timerRef.current)
      timerRef.current = undefined
    }
  }, [])

  const releaseStreamTracks = useCallback(() => {
    const stopFn = activeStopStreamRef.current
    activeStopStreamRef.current = null
    if (stopFn) {
      stopFn()
      return
    }
    const stream = mediaStreamRef.current
    mediaStreamRef.current = null
    if (!stream) return
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // ignore
      }
    }
  }, [])

  const revokeAudioUrl = useCallback(() => {
    const url = audioUrlRef.current
    audioUrlRef.current = null
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url)
    }
  }, [])

  const abortInFlight = useCallback(() => {
    requestAbortRef.current?.abort()
    requestAbortRef.current = null
  }, [])

  const stopActiveRecorder = useCallback((discard: boolean) => {
    if (discard) {
      recordAttemptRef.current += 1
      startingMicRef.current = false
      if (mountedRef.current) setStartingMic(false)
    }
    clearTimer()
    recordingStateRef.current = 'idle'
    if (mountedRef.current) setRecordingState('idle')
    const recorder = mediaRecorderRef.current
    mediaRecorderRef.current = null
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch {
        // ignore
      }
    }
    releaseStreamTracks()
  }, [clearTimer, releaseStreamTracks])

  const loadCapabilities = useCallback(async () => {
    capsAbortRef.current?.abort()
    const controller = new AbortController()
    capsAbortRef.current = controller
    setLoadingCaps(true)
    setUnsupported(false)
    setCapsError(null)
    try {
      const caps = await fetchMeetingCapabilities(controller.signal)
      if (!mountedRef.current || controller.signal.aborted) return
      setCapabilities(caps)
      setSttBaseURL(caps.stt.baseURL)
      setSttModel(caps.stt.model || 'whisper-1')
      setSttApiKey('')
      setEngineChoice(defaultEngineForCapabilities(caps))
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return
      if (err instanceof SignedOut) {
        onSignedOutRef.current?.()
        return
      }
      if (err instanceof ApiError && err.status === 404) {
        setUnsupported(true)
        return
      }
      setCapsError(meetingErrorMessage(tRef.current, err, 'meetings.loadFailed'))
    } finally {
      if (mountedRef.current && capsAbortRef.current === controller) {
        setLoadingCaps(false)
      }
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadCapabilities()
    return () => {
      mountedRef.current = false
      capsAbortRef.current?.abort()
      capsAbortRef.current = null
      stopActiveRecorder(true)
      revokeAudioUrl()
      abortInFlight()
    }
  }, [abortInFlight, loadCapabilities, revokeAudioUrl, stopActiveRecorder])

  const handleClose = useCallback(() => {
    capsAbortRef.current?.abort()
    capsAbortRef.current = null
    stopActiveRecorder(true)
    revokeAudioUrl()
    abortInFlight()
    onClose()
  }, [abortInFlight, onClose, revokeAudioUrl, stopActiveRecorder])

  useEscape(handleClose)

  const switchInputMode = (next: InputMode) => {
    if (next === inputMode) return
    stopActiveRecorder(true)
    setStepError(null)
    inputModeRef.current = next
    setInputMode(next)
  }

  const discardRecording = () => {
    stopActiveRecorder(true)
    revokeAudioUrl()
    setRecordedAudio(null)
    setElapsedSeconds(0)
    setStepError(null)
  }

  const startRecording = async () => {
    if (!canRecordMic || busyPhase !== null || startingMicRef.current || recordingStateRef.current !== 'idle') return
    setStepError(null)
    stopActiveRecorder(true)
    const attempt = ++recordAttemptRef.current
    startingMicRef.current = true
    setStartingMic(true)
    revokeAudioUrl()
    setRecordedAudio(null)
    setElapsedSeconds(0)

    let stopLocalStream: (() => void) | null = null
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      let localStreamStopped = false
      stopLocalStream = () => {
        if (localStreamStopped) return
        localStreamStopped = true
        for (const track of stream.getTracks()) {
          try {
            track.stop()
          } catch {
            // ignore
          }
        }
        if (mediaStreamRef.current === stream) mediaStreamRef.current = null
        if (activeStopStreamRef.current === stopLocalStream) activeStopStreamRef.current = null
      }

      if (
        !mountedRef.current
        || attempt !== recordAttemptRef.current
        || inputModeRef.current !== 'record'
        || stepRef.current !== 'capture'
      ) {
        stopLocalStream()
        return
      }

      mediaStreamRef.current = stream
      activeStopStreamRef.current = stopLocalStream

      const localChunks: Blob[] = []
      const chosenMime = pickRecorderMimeType()
      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream)
      mediaRecorderRef.current = recorder

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          localChunks.push(ev.data)
        }
      }
      recorder.onstop = () => {
        if (attempt === recordAttemptRef.current) clearTimer()
        stopLocalStream?.()
        if (mediaRecorderRef.current === recorder) mediaRecorderRef.current = null
        if (
          !mountedRef.current
          || attempt !== recordAttemptRef.current
          || inputModeRef.current !== 'record'
          || stepRef.current !== 'capture'
        ) {
          return
        }
        recordingStateRef.current = 'idle'
        setRecordingState('idle')
        const blobType = recorder.mimeType || chosenMime || 'audio/webm'
        const blob = new Blob(localChunks, { type: blobType })
        if (blob.size === 0) {
          setStepError(tRef.current('meetings.record.failed'))
          return
        }
        revokeAudioUrl()
        const url = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(blob)
          : null
        audioUrlRef.current = url
        const ext = extensionForMime(blobType)
        setRecordedAudio({
          blob,
          url,
          filename: `meeting-recording.${ext}`,
          mimeType: blobType,
          size: blob.size,
        })
      }

      recorder.start()
      recordingStateRef.current = 'recording'
      setRecordingState('recording')
      clearTimer()
      timerRef.current = setInterval(() => {
        if (recordingStateRef.current === 'recording') {
          setElapsedSeconds((prev) => prev + 1)
        }
      }, 1000)
    } catch (err) {
      stopLocalStream?.()
      if (attempt === recordAttemptRef.current) {
        clearTimer()
        mediaRecorderRef.current = null
        recordingStateRef.current = 'idle'
        if (mountedRef.current) {
          setRecordingState('idle')
          const name = err instanceof Error ? err.name : ''
          if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
            setStepError(tRef.current('meetings.record.permissionDenied'))
          } else {
            setStepError(tRef.current('meetings.record.failed'))
          }
        }
      }
    } finally {
      if (attempt === recordAttemptRef.current) {
        startingMicRef.current = false
        if (mountedRef.current) setStartingMic(false)
      }
    }
  }

  const pauseRecording = () => {
    const recorder = mediaRecorderRef.current
    if (!recorder || recordingStateRef.current !== 'recording') return
    if (typeof recorder.pause === 'function') {
      recorder.pause()
      recordingStateRef.current = 'paused'
      setRecordingState('paused')
    }
  }

  const resumeRecording = () => {
    const recorder = mediaRecorderRef.current
    if (!recorder || recordingStateRef.current !== 'paused') return
    if (typeof recorder.resume === 'function') {
      recorder.resume()
      recordingStateRef.current = 'recording'
      setRecordingState('recording')
    }
  }

  const stopRecording = () => {
    if (recordingStateRef.current === 'idle') return
    stopActiveRecorder(false)
  }

  const maxAudioBytes = capabilities?.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
  const maxAudioMB = Math.round(maxAudioBytes / (1024 * 1024))

  const handlePickedFile = async (file: File | null | undefined) => {
    if (!file) return
    setStepError(null)
    if (file.size === 0) {
      setSelectedFile(null)
      setStepError(t('meetings.file.empty'))
      return
    }
    const ext = detectFileExtension(file.name)
    const mime = file.type.trim().toLowerCase()
    const isTextExt = TEXT_EXTS.has(ext)
    const isTextMime = mime === 'text/plain' || mime === 'text/vtt' || mime === 'application/x-subrip'
    const isAudioExt = AUDIO_EXTS.has(ext)
    const isAudioMime = mime.startsWith('audio/')

    if (isTextExt || (!isAudioExt && isTextMime)) {
      const maxTextBytes = Math.min(2 * 1024 * 1024, (capabilities?.maxTextChars ?? 120_000) * 8)
      if (file.size > maxTextBytes) {
        setSelectedFile(null)
        setStepError(t('meetings.error.textTooLarge', { max: humanSize(maxTextBytes) }))
        return
      }
      const format: 'txt' | 'srt' | 'vtt' = ext === 'srt' ? 'srt' : (ext === 'vtt' || mime === 'text/vtt') ? 'vtt' : 'txt'
      try {
        const text = await readFileAsText(file)
        if (!mountedRef.current) return
        if (!text.trim()) {
          setSelectedFile(null)
          setStepError(t('meetings.file.empty'))
          return
        }
        setSelectedFile({ kind: 'text', file, format, text, filename: file.name, size: file.size })
      } catch {
        if (!mountedRef.current) return
        setSelectedFile(null)
        setStepError(t('meetings.file.readFailed'))
      }
      return
    }

    if (isAudioExt || isAudioMime) {
      if (file.size > maxAudioBytes) {
        setSelectedFile(null)
        setStepError(t('meetings.file.tooLarge', { max: maxAudioMB }))
        return
      }
      setSelectedFile({
        kind: 'audio',
        file,
        filename: file.name,
        mimeType: mime || `audio/${ext || 'webm'}`,
        size: file.size,
      })
      return
    }

    setSelectedFile(null)
    setStepError(t('meetings.file.unsupported'))
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer?.files?.[0]
    void handlePickedFile(file)
  }

  const handleSaveSttConfig = async (e: FormEvent) => {
    e.preventDefault()
    if (!capabilities || savingSttConfig) return
    setSavingSttConfig(true)
    setSttConfigError(null)
    setSttConfigSaved(false)
    const locked = new Set(capabilities.stt.locked)
    const patch: { baseURL?: string; model?: string; apiKey?: string } = {}
    if (!locked.has('baseURL')) patch.baseURL = sttBaseURL.trim()
    if (!locked.has('model')) patch.model = sttModel.trim()
    if (!locked.has('apiKey') && sttApiKey.trim()) patch.apiKey = sttApiKey.trim()

    const controller = new AbortController()
    requestAbortRef.current?.abort()
    requestAbortRef.current = controller
    try {
      const res = await saveMeetingSttConfig(patch, controller.signal)
      if (!mountedRef.current) return
      setCapabilities((prev) => (prev ? { ...prev, stt: res.stt } : prev))
      setSttBaseURL(res.stt.baseURL)
      setSttModel(res.stt.model || 'whisper-1')
      setSttApiKey('')
      setSttConfigSaved(true)
      if (res.stt.configured) setEngineChoice('stt')
      // Refresh full capabilities in background so reusableConnections/localCli stay fresh
      try {
        const fresh = await fetchMeetingCapabilities(controller.signal)
        if (mountedRef.current && !controller.signal.aborted) {
          setCapabilities(fresh)
          setSttBaseURL(fresh.stt.baseURL)
          setSttModel(fresh.stt.model || 'whisper-1')
        }
      } catch {
        // Keep the authoritative `res.stt` already applied above
      }
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return
      if (err instanceof SignedOut) {
        onSignedOutRef.current?.()
        return
      }
      setSttConfigError(meetingErrorMessage(tRef.current, err, 'meetings.error.invalid_stt_config'))
    } finally {
      if (requestAbortRef.current === controller) requestAbortRef.current = null
      if (mountedRef.current) setSavingSttConfig(false)
    }
  }

  const populateReviewFromDraft = useCallback((draft: MeetingSummaryDraft, transcriptText: string) => {
    stopActiveRecorder(true)
    const hasTranscript = Boolean(transcriptText.trim())
    setDraftTitle(draft.title || titleHint.trim())
    setDraftDate(draft.meetingDate || todayDateString())
    setDraftSummary(draft.summary || '')
    setDraftParticipants(draft.participants.join(', '))
    setDraftTags(draft.tags.join(', '))
    setDraftKeyPoints(draft.keyPoints.join('\n'))
    setDraftDecisions(draft.decisions.join('\n'))
    setDraftOpenItems(draft.openItems.join('\n'))
    setDraftTranscript(transcriptText)
    setHasTranscriptSection(hasTranscript)
    setIncludeTranscript(hasTranscript)
    setDraftTodos(
      draft.todos.slice(0, MAX_MEETING_TODOS).map((item) => {
        const detailParts = [item.detail.trim()]
        if (item.dueHint.trim() && !item.detail.toLowerCase().includes(item.dueHint.trim().toLowerCase())) {
          detailParts.push(item.dueHint.trim())
        }
        return {
          id: `todo-${++todoSeqRef.current}`,
          selected: !item.duplicateOfExisting,
          title: item.title,
          detail: detailParts.filter(Boolean).join(' · '),
          ownerBotId: matchOwnerBotId(item.ownerHint, roster),
          duplicateOfExisting: item.duplicateOfExisting,
        }
      }),
    )
    stepRef.current = 'review'
    setStep('review')
  }, [roster, stopActiveRecorder, titleHint])

  const enterManualReview = useCallback((transcriptText: string) => {
    stopActiveRecorder(true)
    const hasTranscript = Boolean(transcriptText.trim())
    setDraftTitle(titleHint.trim())
    setDraftDate(todayDateString())
    setDraftSummary('')
    setDraftParticipants('')
    setDraftTags('')
    setDraftKeyPoints('')
    setDraftDecisions('')
    setDraftOpenItems('')
    setDraftTranscript(transcriptText)
    setHasTranscriptSection(hasTranscript)
    setIncludeTranscript(hasTranscript)
    setDraftTodos([])
    setStepError(null)
    stepRef.current = 'review'
    setStep('review')
  }, [stopActiveRecorder, titleHint])

  const runTranscribeRequest = async (signal: AbortSignal): Promise<{ transcript: string; truncated: boolean }> => {
    if (inputMode === 'paste') {
      const text = pastedText.trim()
      if (!text) throw new ApiError('empty transcript', 400, 'empty_transcript')
      const res = await transcribeMeeting(
        { mode: 'text', text, format: detectPastedFormat(text) },
        signal,
      )
      return { transcript: res.transcript, truncated: res.truncated }
    }

    if (inputMode === 'file' && selectedFile?.kind === 'text') {
      const res = await transcribeMeeting(
        { mode: 'text', text: selectedFile.text, format: selectedFile.format },
        signal,
      )
      return { transcript: res.transcript, truncated: res.truncated }
    }

    const audioSource = inputMode === 'record'
      ? recordedAudio
        ? { blob: recordedAudio.blob, filename: recordedAudio.filename, mimeType: recordedAudio.mimeType, size: recordedAudio.size }
        : null
      : selectedFile?.kind === 'audio'
        ? { blob: selectedFile.file, filename: selectedFile.filename, mimeType: selectedFile.mimeType, size: selectedFile.size }
        : null

    if (!audioSource) {
      throw new ApiError('empty audio', 400, 'empty_transcript')
    }
    if (audioSource.size > maxAudioBytes) {
      throw new ApiError(t('meetings.file.tooLarge', { max: maxAudioMB }), 413, 'audio_too_large')
    }

    const audioBase64 = await fileToBase64(audioSource.blob)
    signal.throwIfAborted()

    let payload: MeetingTranscribeRequest
    if (engineChoice === 'local_cli') {
      payload = {
        mode: 'local_cli',
        audioBase64,
        filename: audioSource.filename,
        mimeType: audioSource.mimeType,
        ...(language !== 'auto' ? { language } : {}),
      }
    } else if (engineChoice.startsWith('conn:')) {
      payload = {
        mode: 'api',
        audioBase64,
        filename: audioSource.filename,
        mimeType: audioSource.mimeType,
        ...(language !== 'auto' ? { language } : {}),
        source: 'connection',
        connectionId: engineChoice.slice(5),
      }
    } else {
      payload = {
        mode: 'api',
        audioBase64,
        filename: audioSource.filename,
        mimeType: audioSource.mimeType,
        ...(language !== 'auto' ? { language } : {}),
        source: 'stt',
      }
    }

    const res = await transcribeMeeting(payload, signal)
    return { transcript: res.transcript, truncated: res.truncated }
  }

  const runSummarizeForTranscript = async (transcriptText: string, signal: AbortSignal) => {
    setBusyPhase('summarizing')
    const draft = await summarizeMeeting(
      {
        transcript: transcriptText,
        ...(titleHint.trim() ? { titleHint: titleHint.trim() } : {}),
        meetingDate: todayDateString(),
        ...(language !== 'auto' ? { languageHint: language } : {}),
      },
      signal,
    )
    if (!mountedRef.current || signal.aborted) return
    populateReviewFromDraft(draft, transcriptText)
  }

  const handleTranscribe = async (andSummarize: boolean) => {
    if (busyPhase !== null) return
    setStepError(null)
    const controller = new AbortController()
    requestAbortRef.current?.abort()
    requestAbortRef.current = controller
    try {
      setBusyPhase('transcribing')
      const result = await runTranscribeRequest(controller.signal)
      if (!mountedRef.current || controller.signal.aborted) return
      setCleanedTranscript(result.transcript)
      setTranscriptTruncated(result.truncated)

      if (!andSummarize) return

      if (capabilities?.demoMode) {
        enterManualReview(result.transcript)
        return
      }

      await runSummarizeForTranscript(result.transcript, controller.signal)
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return
      if (err instanceof SignedOut) {
        onSignedOutRef.current?.()
        return
      }
      setStepError(meetingErrorMessage(tRef.current, err))
    } finally {
      if (requestAbortRef.current === controller) requestAbortRef.current = null
      if (mountedRef.current) setBusyPhase(null)
    }
  }

  const handleSummarizeExistingTranscript = async () => {
    if (busyPhase !== null || !cleanedTranscript.trim()) return
    setStepError(null)
    if (capabilities?.demoMode) {
      enterManualReview(cleanedTranscript)
      return
    }
    const controller = new AbortController()
    requestAbortRef.current?.abort()
    requestAbortRef.current = controller
    try {
      await runSummarizeForTranscript(cleanedTranscript, controller.signal)
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return
      if (err instanceof SignedOut) {
        onSignedOutRef.current?.()
        return
      }
      setStepError(meetingErrorMessage(tRef.current, err))
    } finally {
      if (requestAbortRef.current === controller) requestAbortRef.current = null
      if (mountedRef.current) setBusyPhase(null)
    }
  }

  const handleEditManuallyFromCapture = () => {
    const fallbackText = cleanedTranscript.trim()
      || (inputMode === 'paste' ? pastedText.trim() : '')
      || (inputMode === 'file' && selectedFile?.kind === 'text' ? selectedFile.text.trim() : '')
    enterManualReview(fallbackText)
  }

  const handleCommit = async (e: FormEvent) => {
    e.preventDefault()
    if (busyPhase !== null) return
    const title = draftTitle.trim()
    if (!title) {
      setStepError(t('meetings.error.empty_title'))
      return
    }
    setStepError(null)
    setBusyPhase('committing')
    const controller = new AbortController()
    requestAbortRef.current?.abort()
    requestAbortRef.current = controller
    try {
      const todos = draftTodos
        .filter((item) => item.selected && item.title.trim())
        .map((item) => ({
          title: item.title.trim(),
          ...(item.detail.trim() ? { detail: item.detail.trim() } : {}),
          ownerBotId: item.ownerBotId || null,
        }))

      const result = await commitMeetingNotes(
        {
          title,
          ...(draftDate.trim() ? { meetingDate: draftDate.trim() } : {}),
          ...(draftSummary.trim() ? { summary: draftSummary.trim() } : {}),
          participants: parseCommaList(draftParticipants),
          tags: parseCommaList(draftTags),
          keyPoints: parseLines(draftKeyPoints),
          decisions: parseLines(draftDecisions),
          openItems: parseLines(draftOpenItems),
          ...(includeTranscript && draftTranscript.trim() ? { transcript: draftTranscript.trim() } : {}),
          todos,
        },
        controller.signal,
      )
      if (!mountedRef.current || controller.signal.aborted) return
      stopActiveRecorder(true)
      setCommitResult(result)
      stepRef.current = 'done'
      setStep('done')
      onCommitted?.(result)
    } catch (err) {
      if (!mountedRef.current || isAbortError(err)) return
      if (err instanceof SignedOut) {
        onSignedOutRef.current?.()
        return
      }
      setStepError(meetingErrorMessage(tRef.current, err, 'meetings.error.invalid_meeting_commit'))
    } finally {
      if (requestAbortRef.current === controller) requestAbortRef.current = null
      if (mountedRef.current) setBusyPhase(null)
    }
  }

  const handleRecordAnother = () => {
    stopActiveRecorder(true)
    revokeAudioUrl()
    setRecordedAudio(null)
    setElapsedSeconds(0)
    setSelectedFile(null)
    setPastedText('')
    setTitleHint('')
    setCleanedTranscript('')
    setTranscriptTruncated(false)
    setDraftTranscript('')
    setHasTranscriptSection(false)
    setDraftTodos([])
    setCommitResult(null)
    setStepError(null)
    stepRef.current = 'capture'
    setStep('capture')
  }

  const addManualTodo = () => {
    setDraftTodos((prev) => {
      if (prev.length >= MAX_MEETING_TODOS) return prev
      return [
        ...prev,
        {
          id: `todo-${++todoSeqRef.current}`,
          selected: true,
          title: '',
          detail: '',
          ownerBotId: '',
          duplicateOfExisting: false,
        },
      ]
    })
  }

  const updateTodoRow = (id: string, patch: Partial<EditableTodo>) => {
    setDraftTodos((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }

  const removeTodoRow = (id: string) => {
    setDraftTodos((prev) => prev.filter((item) => item.id !== id))
  }

  const isAudioInput = inputMode === 'record' || (inputMode === 'file' && selectedFile?.kind === 'audio')
  const hasReadyInput = inputMode === 'record'
    ? Boolean(recordedAudio)
    : inputMode === 'file'
      ? Boolean(selectedFile)
      : Boolean(pastedText.trim())
  const canOpenManual = Boolean(cleanedTranscript.trim())
    || (inputMode === 'paste' && Boolean(pastedText.trim()))
    || (inputMode === 'file' && selectedFile?.kind === 'text')

  const rosterEntries = Object.entries(roster)
  const busy = busyPhase !== null || savingSttConfig
  const sttLockedSet = new Set(capabilities?.stt.locked ?? [])

  return (
    <div
      className="modal-scrim"
      onMouseDown={(e) => { scrimDown.current = e.target === e.currentTarget }}
      onClick={(e) => {
        if (e.target === e.currentTarget && scrimDown.current) handleClose()
        scrimDown.current = false
      }}
    >
      <div
        className="modal meeting-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('meetings.title')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div className="modal-title meeting-title">
            <MicIcon size={15} />
            <span>{t('meetings.title')}</span>
          </div>
          <button
            type="button"
            className="modal-close"
            onClick={handleClose}
            aria-label={t('meetings.close')}
            title={t('meetings.close')}
          >
            <XIcon size={15} />
          </button>
        </div>

        <p className="meeting-subtitle">{t('meetings.subtitle')}</p>

        {loadingCaps ? (
          <div className="meeting-state-box" role="status">{t('meetings.loading')}</div>
        ) : unsupported ? (
          <div className="meeting-state-box" role="status">{t('meetings.unsupported')}</div>
        ) : capsError || !capabilities ? (
          <div className="meeting-state-box">
            <div className="form-error" role="alert">{capsError ?? t('meetings.loadFailed')}</div>
            <button type="button" className="vault-small-btn" onClick={() => { void loadCapabilities() }}>
              {t('meetings.retry')}
            </button>
          </div>
        ) : (
          <>
            <div className="meeting-steps" aria-label={t('meetings.title')}>
              <span className={`meeting-step-pill${step === 'capture' ? ' active' : ''}`}>
                {t('meetings.step.capture')}
              </span>
              <span className={`meeting-step-pill${step === 'review' ? ' active' : ''}`}>
                {t('meetings.step.review')}
              </span>
              <span className={`meeting-step-pill${step === 'done' ? ' active' : ''}`}>
                {t('meetings.step.done')}
              </span>
            </div>

            {stepError ? <div className="form-error meeting-error" role="alert">{stepError}</div> : null}

            {step === 'capture' ? (
              <div className="meeting-body">
                {capabilities.demoMode ? (
                  <div className="meeting-info-banner" role="status">{t('meetings.demoHint')}</div>
                ) : null}

                <div className="meeting-mode-tabs" role="tablist">
                  {(['record', 'file', 'paste'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      aria-selected={inputMode === m}
                      className={`meeting-mode-tab${inputMode === m ? ' active' : ''}`}
                      disabled={busy}
                      onClick={() => switchInputMode(m)}
                    >
                      {t(`meetings.mode.${m}` as MessageKey)}
                    </button>
                  ))}
                </div>

                {inputMode === 'record' ? (
                  <div className="meeting-panel">
                    {!canRecordMic ? (
                      <p className="meeting-hint">{t('meetings.record.unavailable')}</p>
                    ) : (
                      <>
                        <div className="meeting-recorder-row">
                          <span className={`meeting-rec-dot${recordingState === 'recording' ? ' live' : ''}`} aria-hidden="true" />
                          <span className="meeting-timer">{formatDuration(elapsedSeconds)}</span>
                          <span className="meeting-rec-status">
                            {recordingState === 'recording'
                              ? t('meetings.record.recording')
                              : recordingState === 'paused'
                                ? t('meetings.record.paused')
                                : recordedAudio
                                  ? t('meetings.record.captured', { size: humanSize(recordedAudio.size) })
                                  : t('meetings.record.ready')}
                          </span>
                        </div>
                        <div className="meeting-recorder-controls">
                          {recordingState === 'idle' ? (
                            <button
                              type="button"
                              className="meeting-primary-btn"
                              disabled={busy || startingMic}
                              onClick={() => { void startRecording() }}
                            >
                              <MicIcon size={14} />
                              <span>{t('meetings.record.start')}</span>
                            </button>
                          ) : (
                            <>
                              {recordingState === 'recording' ? (
                                <button type="button" className="vault-small-btn" onClick={pauseRecording}>
                                  <PauseIcon size={12} />
                                  <span>{t('meetings.record.pause')}</span>
                                </button>
                              ) : (
                                <button type="button" className="vault-small-btn" onClick={resumeRecording}>
                                  <PlayIcon size={12} />
                                  <span>{t('meetings.record.resume')}</span>
                                </button>
                              )}
                              <button type="button" className="meeting-stop-btn" onClick={stopRecording}>
                                <SquareIcon size={12} />
                                <span>{t('meetings.record.stop')}</span>
                              </button>
                            </>
                          )}
                          {recordedAudio && recordingState === 'idle' ? (
                            <button type="button" className="vault-small-btn" disabled={busy} onClick={discardRecording}>
                              {t('meetings.record.discard')}
                            </button>
                          ) : null}
                        </div>
                        {recordedAudio?.url ? (
                          <audio className="meeting-audio-preview" controls src={recordedAudio.url} />
                        ) : null}
                      </>
                    )}
                  </div>
                ) : inputMode === 'file' ? (
                  <div className="meeting-panel">
                    <div
                      className={`meeting-dropzone${dragOver ? ' over' : ''}`}
                      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                      onDragLeave={() => setDragOver(false)}
                      onDrop={handleDrop}
                    >
                      <input
                        id={fileInputId}
                        type="file"
                        className="meeting-file-input"
                        accept={ACCEPT_FILES}
                        disabled={busy}
                        onChange={(e) => {
                          void handlePickedFile(e.target.files?.[0])
                          e.target.value = ''
                        }}
                      />
                      <p className="meeting-hint">{t('meetings.file.dropHint')}</p>
                      <label htmlFor={fileInputId} className="vault-small-btn meeting-file-btn">
                        {t('meetings.file.choose')}
                      </label>
                    </div>
                    {selectedFile ? (
                      <div className="meeting-file-chip">
                        <span className="meeting-file-chip-name">{selectedFile.filename}</span>
                        <span className="meeting-file-chip-meta">
                          {selectedFile.kind === 'audio' ? t('meetings.file.kindAudio') : t('meetings.file.kindText')}
                          {' · '}
                          {humanSize(selectedFile.size)}
                        </span>
                        <button
                          type="button"
                          className="vault-small-btn"
                          disabled={busy}
                          onClick={() => { setSelectedFile(null); setStepError(null) }}
                        >
                          {t('meetings.file.clear')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="meeting-panel">
                    <label className="meeting-field">
                      <span className="conn-label">{t('meetings.paste.label')}</span>
                      <textarea
                        className="meeting-textarea"
                        rows={6}
                        value={pastedText}
                        disabled={busy}
                        placeholder={t('meetings.paste.placeholder')}
                        onChange={(e) => setPastedText(e.target.value)}
                      />
                    </label>
                  </div>
                )}

                <div className="meeting-meta-row">
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.field.titleHint')}</span>
                    <input
                      type="text"
                      value={titleHint}
                      maxLength={160}
                      disabled={busy}
                      placeholder={t('meetings.field.titleHintPlaceholder')}
                      onChange={(e) => setTitleHint(e.target.value)}
                    />
                  </label>
                  <label className="meeting-field meeting-lang-field">
                    <span className="conn-label">{t('meetings.field.language')}</span>
                    <select
                      value={language}
                      disabled={busy}
                      onChange={(e) => setLanguage(e.target.value as LanguageChoice)}
                    >
                      <option value="auto">{t('meetings.lang.auto')}</option>
                      <option value="zh">{t('meetings.lang.zh')}</option>
                      <option value="en">{t('meetings.lang.en')}</option>
                      <option value="ja">{t('meetings.lang.ja')}</option>
                    </select>
                  </label>
                </div>

                {isAudioInput ? (
                  <div className="meeting-engine-section">
                    <label className="meeting-field">
                      <span className="conn-label">{t('meetings.engine.label')}</span>
                      <select
                        value={engineChoice}
                        disabled={busy}
                        onChange={(e) => setEngineChoice(e.target.value)}
                      >
                        <option value="stt">
                          {capabilities.stt.configured
                            ? t('meetings.engine.sttConfigured', { model: capabilities.stt.model || 'whisper-1' })
                            : t('meetings.engine.sttUnconfigured')}
                        </option>
                        {capabilities.reusableConnections.map((conn) => (
                          <option key={conn.id} value={`conn:${conn.id}`}>
                            {t('meetings.engine.connection', { name: conn.name || conn.provider })}
                          </option>
                        ))}
                        <option value="local_cli" disabled={!capabilities.localCli.available}>
                          {capabilities.localCli.available && capabilities.localCli.engine
                            ? t('meetings.engine.localCli', { engine: capabilities.localCli.engine })
                            : t('meetings.engine.localCliUnavailable')}
                        </option>
                      </select>
                    </label>

                    {capabilities.localCli.needsModelPath ? (
                      <p className="meeting-hint">{t('meetings.engine.localCliNeedsModel')}</p>
                    ) : null}
                    {engineChoice === 'local_cli' && capabilities.localCli.engine === 'whisper-cli' && !capabilities.localCli.hasFfmpeg ? (
                      <p className="meeting-hint">{t('meetings.engine.localCliNoFfmpeg')}</p>
                    ) : null}

                    <div className="meeting-stt-drawer">
                      <button
                        type="button"
                        className="meeting-drawer-toggle"
                        aria-expanded={sttConfigOpen}
                        onClick={() => {
                          setSttConfigOpen((o) => !o)
                          setSttConfigError(null)
                          setSttConfigSaved(false)
                        }}
                      >
                        <ChevronRightIcon size={13} className={`wiki-chevron${sttConfigOpen ? ' open' : ''}`} />
                        <span>{t('meetings.sttConfig.toggle')}</span>
                      </button>

                      {sttConfigOpen ? (
                        <form className="conn-form meeting-stt-form" onSubmit={(e) => { void handleSaveSttConfig(e) }}>
                          {sttConfigError ? (
                            <div className="form-error" role="alert">{sttConfigError}</div>
                          ) : null}
                          {sttConfigSaved ? (
                            <div className="wiki-sync-notice" role="status">{t('meetings.sttConfig.saved')}</div>
                          ) : null}
                          <label className="meeting-field">
                            <span className="conn-label">
                              {t('meetings.sttConfig.baseURL')}
                              {sttLockedSet.has('baseURL') ? ` · ${t('meetings.sttConfig.lockedHint')}` : ''}
                            </span>
                            <input
                              type="text"
                              value={sttBaseURL}
                              disabled={savingSttConfig || sttLockedSet.has('baseURL')}
                              placeholder={t('meetings.sttConfig.baseURLPlaceholder')}
                              onChange={(e) => setSttBaseURL(e.target.value)}
                            />
                          </label>
                          <label className="meeting-field">
                            <span className="conn-label">
                              {t('meetings.sttConfig.model')}
                              {sttLockedSet.has('model') ? ` · ${t('meetings.sttConfig.lockedHint')}` : ''}
                            </span>
                            <input
                              type="text"
                              value={sttModel}
                              disabled={savingSttConfig || sttLockedSet.has('model')}
                              placeholder="whisper-1"
                              onChange={(e) => setSttModel(e.target.value)}
                            />
                          </label>
                          <label className="meeting-field">
                            <span className="conn-label">
                              {t('meetings.sttConfig.apiKey')}
                              {sttLockedSet.has('apiKey') ? ` · ${t('meetings.sttConfig.lockedHint')}` : ''}
                            </span>
                            <input
                              type="password"
                              value={sttApiKey}
                              autoComplete="off"
                              disabled={savingSttConfig || sttLockedSet.has('apiKey')}
                              placeholder={
                                capabilities.stt.key.set
                                  ? t('meetings.sttConfig.apiKeySavedPlaceholder', { masked: capabilities.stt.key.masked })
                                  : t('meetings.sttConfig.apiKeyPlaceholder')
                              }
                              onChange={(e) => setSttApiKey(e.target.value)}
                            />
                          </label>
                          <div className="meeting-stt-actions">
                            <button
                              type="submit"
                              className="vault-small-btn primary"
                              disabled={savingSttConfig || (sttLockedSet.has('baseURL') && sttLockedSet.has('model') && sttLockedSet.has('apiKey'))}
                            >
                              {savingSttConfig ? t('meetings.sttConfig.saving') : t('meetings.sttConfig.save')}
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {cleanedTranscript ? (
                  <div className="meeting-transcript-preview">
                    <div className="meeting-transcript-head">
                      <span className="conn-label">
                        {t('meetings.transcriptPreview.heading', { count: cleanedTranscript.length })}
                      </span>
                      {transcriptTruncated ? (
                        <span className="meeting-hint">{t('meetings.transcriptPreview.truncated')}</span>
                      ) : null}
                    </div>
                    <textarea
                      className="meeting-textarea"
                      rows={5}
                      value={cleanedTranscript}
                      disabled={busy}
                      onChange={(e) => setCleanedTranscript(e.target.value)}
                    />
                    <div className="meeting-preview-actions">
                      <button
                        type="button"
                        className="vault-small-btn"
                        disabled={busy}
                        onClick={() => enterManualReview(cleanedTranscript)}
                      >
                        {t('meetings.action.editManually')}
                      </button>
                      {!capabilities.demoMode ? (
                        <button
                          type="button"
                          className="meeting-primary-btn"
                          disabled={busy || !cleanedTranscript.trim()}
                          onClick={() => { void handleSummarizeExistingTranscript() }}
                        >
                          {busyPhase === 'summarizing' ? t('meetings.status.summarizing') : t('meetings.action.summarize')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <div className="meeting-footer">
                  {canOpenManual ? (
                    <button
                      type="button"
                      className="vault-small-btn"
                      disabled={busy}
                      onClick={handleEditManuallyFromCapture}
                    >
                      {t('meetings.action.editManually')}
                    </button>
                  ) : null}
                  <span className="spacer" />
                  {isAudioInput ? (
                    <button
                      type="button"
                      className="vault-small-btn"
                      disabled={busy || startingMic || !hasReadyInput || recordingState !== 'idle'}
                      onClick={() => { void handleTranscribe(false) }}
                    >
                      {busyPhase === 'transcribing' ? t('meetings.status.transcribing') : t('meetings.action.transcribeOnly')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="meeting-primary-btn"
                    disabled={busy || startingMic || !hasReadyInput || recordingState !== 'idle'}
                    onClick={() => { void handleTranscribe(true) }}
                  >
                    {busyPhase === 'transcribing'
                      ? t('meetings.status.transcribing')
                      : busyPhase === 'summarizing'
                        ? t('meetings.status.summarizing')
                        : t('meetings.action.transcribeAndSummarize')}
                  </button>
                </div>
              </div>
            ) : step === 'review' ? (
              <form className="conn-form meeting-body meeting-review-form" onSubmit={(e) => { void handleCommit(e) }}>
                <p className="meeting-hint">{t('meetings.review.hint')}</p>

                <div className="meeting-meta-row">
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.review.title')}</span>
                    <input
                      type="text"
                      required
                      maxLength={160}
                      value={draftTitle}
                      disabled={busy}
                      placeholder={t('meetings.review.titlePlaceholder')}
                      onChange={(e) => setDraftTitle(e.target.value)}
                    />
                  </label>
                  <label className="meeting-field meeting-date-field">
                    <span className="conn-label">{t('meetings.review.date')}</span>
                    <input
                      type="date"
                      value={draftDate}
                      disabled={busy}
                      onChange={(e) => setDraftDate(e.target.value)}
                    />
                  </label>
                </div>

                <label className="meeting-field">
                  <span className="conn-label">{t('meetings.review.summary')}</span>
                  <textarea
                    className="meeting-textarea"
                    rows={2}
                    maxLength={300}
                    value={draftSummary}
                    disabled={busy}
                    placeholder={t('meetings.review.summaryPlaceholder')}
                    onChange={(e) => setDraftSummary(e.target.value)}
                  />
                </label>

                <div className="meeting-meta-row">
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.review.participants')}</span>
                    <input
                      type="text"
                      value={draftParticipants}
                      disabled={busy}
                      placeholder={t('meetings.review.participantsPlaceholder')}
                      onChange={(e) => setDraftParticipants(e.target.value)}
                    />
                  </label>
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.review.tags')}</span>
                    <input
                      type="text"
                      value={draftTags}
                      disabled={busy}
                      placeholder={t('meetings.review.tagsPlaceholder')}
                      onChange={(e) => setDraftTags(e.target.value)}
                    />
                  </label>
                </div>

                <label className="meeting-field">
                  <span className="conn-label">{t('meetings.review.keyPoints')}</span>
                  <textarea
                    className="meeting-textarea"
                    rows={3}
                    value={draftKeyPoints}
                    disabled={busy}
                    onChange={(e) => setDraftKeyPoints(e.target.value)}
                  />
                </label>

                <div className="meeting-meta-row">
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.review.decisions')}</span>
                    <textarea
                      className="meeting-textarea"
                      rows={3}
                      value={draftDecisions}
                      disabled={busy}
                      onChange={(e) => setDraftDecisions(e.target.value)}
                    />
                  </label>
                  <label className="meeting-field">
                    <span className="conn-label">{t('meetings.review.openItems')}</span>
                    <textarea
                      className="meeting-textarea"
                      rows={3}
                      value={draftOpenItems}
                      disabled={busy}
                      onChange={(e) => setDraftOpenItems(e.target.value)}
                    />
                  </label>
                </div>

                {hasTranscriptSection || draftTranscript.length > 0 ? (
                  <div className="meeting-transcript-toggle-box">
                    <label className="meeting-checkbox-label">
                      <input
                        type="checkbox"
                        checked={includeTranscript}
                        disabled={busy}
                        onChange={(e) => setIncludeTranscript(e.target.checked)}
                      />
                      <span>{t('meetings.review.includeTranscript')}</span>
                    </label>
                    {includeTranscript ? (
                      <textarea
                        className="meeting-textarea"
                        rows={4}
                        aria-label={t('meetings.review.transcriptLabel')}
                        value={draftTranscript}
                        disabled={busy}
                        onChange={(e) => setDraftTranscript(e.target.value)}
                      />
                    ) : null}
                  </div>
                ) : null}

                <div className="meeting-todos-section">
                  <div className="meeting-todos-head">
                    <span className="conn-label">{t('meetings.review.todosHeading')}</span>
                    <button
                      type="button"
                      className="vault-small-btn"
                      disabled={busy || draftTodos.length >= MAX_MEETING_TODOS}
                      onClick={addManualTodo}
                    >
                      <PlusIcon size={12} />
                      <span>{t('meetings.review.addTodo')}</span>
                    </button>
                  </div>

                  {draftTodos.length === 0 ? (
                    <p className="meeting-hint">{t('meetings.review.todosEmpty')}</p>
                  ) : (
                    <ul className="meeting-todo-list">
                      {draftTodos.map((item) => (
                        <li key={item.id} className="meeting-todo-item">
                          <input
                            type="checkbox"
                            className="meeting-todo-check"
                            checked={item.selected}
                            disabled={busy}
                            aria-label={item.title || t('meetings.review.todoTitlePlaceholder')}
                            onChange={(e) => updateTodoRow(item.id, { selected: e.target.checked })}
                          />
                          <div className="meeting-todo-fields">
                            <div className="meeting-todo-top">
                              <input
                                type="text"
                                className="meeting-todo-title-input"
                                value={item.title}
                                maxLength={MAX_TODO_TITLE_CHARS}
                                disabled={busy}
                                placeholder={t('meetings.review.todoTitlePlaceholder')}
                                onChange={(e) => updateTodoRow(item.id, { title: e.target.value })}
                              />
                              {item.duplicateOfExisting ? (
                                <span className="meeting-dup-badge">{t('meetings.review.duplicateBadge')}</span>
                              ) : null}
                            </div>
                            <div className="meeting-todo-bottom">
                              <input
                                type="text"
                                className="meeting-todo-detail-input"
                                value={item.detail}
                                maxLength={500}
                                disabled={busy}
                                placeholder={t('meetings.review.todoDetailPlaceholder')}
                                onChange={(e) => updateTodoRow(item.id, { detail: e.target.value })}
                              />
                              <select
                                className="meeting-todo-owner"
                                aria-label={t('meetings.review.todoOwner')}
                                value={item.ownerBotId}
                                disabled={busy}
                                onChange={(e) => updateTodoRow(item.id, { ownerBotId: e.target.value })}
                              >
                                <option value="">{t('meetings.review.todoOwnerNone')}</option>
                                {rosterEntries.map(([id, info]) => (
                                  <option key={id} value={id}>{info.name}</option>
                                ))}
                              </select>
                            </div>
                          </div>
                          <button
                            type="button"
                            className="vault-small-btn danger"
                            aria-label={t('meetings.review.removeTodo')}
                            title={t('meetings.review.removeTodo')}
                            disabled={busy}
                            onClick={() => removeTodoRow(item.id)}
                          >
                            <XIcon size={12} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="meeting-footer">
                  <button
                    type="button"
                    className="vault-small-btn"
                    disabled={busy}
                    onClick={() => {
                      setStepError(null)
                      setHasTranscriptSection(false)
                      stepRef.current = 'capture'
                      setStep('capture')
                    }}
                  >
                    {t('meetings.review.back')}
                  </button>
                  <span className="spacer" />
                  <button
                    type="submit"
                    className="meeting-primary-btn"
                    disabled={busy || !draftTitle.trim()}
                  >
                    {busyPhase === 'committing' ? t('meetings.review.committing') : t('meetings.review.commit')}
                  </button>
                </div>
              </form>
            ) : commitResult ? (
              <div className="meeting-body meeting-done-view">
                <div className="meeting-done-card">
                  <h3 className="meeting-done-heading">{t('meetings.done.heading')}</h3>
                  <div className="meeting-done-page">
                    <span className="meeting-done-label">{t('meetings.done.wikiPage')}</span>
                    <div className="meeting-done-page-row">
                      <strong>{commitResult.page.title}</strong>
                      <code className="wiki-slug-pill">{commitResult.page.id}</code>
                    </div>
                  </div>
                  <p className="meeting-done-todos">
                    {commitResult.todosCreated.length === 0
                      ? t('meetings.done.todosCreatedZero')
                      : commitResult.todosCreated.length === 1
                        ? t('meetings.done.todosCreatedOne')
                        : t('meetings.done.todosCreatedMany', { count: commitResult.todosCreated.length })}
                  </p>
                  {commitResult.todosSkippedDuplicate > 0 ? (
                    <p className="meeting-hint">
                      {t('meetings.done.todosSkipped', { count: commitResult.todosSkippedDuplicate })}
                    </p>
                  ) : null}
                </div>

                <div className="meeting-footer">
                  <button type="button" className="vault-small-btn" onClick={handleRecordAnother}>
                    {t('meetings.done.recordAnother')}
                  </button>
                  <span className="spacer" />
                  {onOpenWikiPage ? (
                    <button
                      type="button"
                      className="meeting-primary-btn"
                      onClick={() => onOpenWikiPage(commitResult.page.id)}
                    >
                      {t('meetings.done.viewInWiki')}
                    </button>
                  ) : null}
                  <button type="button" className="vault-small-btn" onClick={handleClose}>
                    {t('meetings.done.done')}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
