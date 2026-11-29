import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  MeetingCapabilities,
  MeetingCommitResult,
  MeetingSummaryDraft,
  MeetingTranscribeResult,
} from '../types'
import { MeetingNotesDialog } from './MeetingNotesDialog'

const ROSTER = {
  chief: { name: 'Chief', emoji: '🧭' },
  scout: { name: 'Scout', emoji: '🔎' },
}

const BASE_CAPABILITIES: MeetingCapabilities = {
  demoMode: false,
  maxAudioBytes: 20 * 1024 * 1024,
  maxTextChars: 120_000,
  stt: {
    baseURL: 'https://stt.example.test/v1',
    model: 'whisper-1',
    key: { set: true, masked: '****5678', source: 'file' },
    locked: [],
    configured: true,
  },
  reusableConnections: [
    {
      id: 'conn-1',
      name: 'OpenAI Primary',
      provider: 'openai',
      baseURL: 'https://api.openai.com/v1',
      isDefault: true,
      hasKey: true,
    },
  ],
  localCli: {
    available: true,
    engine: 'whisper-cli',
    model: '/models/ggml-base.bin',
    hasFfmpeg: true,
    needsModelPath: false,
  },
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('MeetingNotesDialog', () => {
  it('pastes text, transcribes & summarizes, unchecks duplicate to-dos by default, commits, and jumps to Wiki', async () => {
    const calls: { method: string; url: string; body: unknown }[] = []
    const onOpenWikiPage = vi.fn()
    const onCommitted = vi.fn()

    const transcribeRes: MeetingTranscribeResult = {
      transcript: 'Alice: Let us launch v2 on Friday. Scout will audit pricing.',
      engine: 'text',
      format: 'txt',
      charCount: 58,
      truncated: false,
    }
    const summaryRes: MeetingSummaryDraft = {
      title: 'Weekly Product Sync',
      meetingDate: '2026-11-29',
      summary: 'Aligned on Friday v2 launch and pricing audit.',
      participants: ['Alice', 'Scout'],
      tags: ['product', 'launch'],
      keyPoints: ['Launch v2 on Friday'],
      decisions: ['Freeze scope on Thursday'],
      openItems: ['Confirm press release timing'],
      todos: [
        {
          title: 'Audit competitor pricing',
          detail: 'Compare top 3 tiers',
          ownerHint: 'Scout',
          dueHint: 'Thursday',
          duplicateOfExisting: false,
        },
        {
          title: 'Send weekly status email',
          detail: 'Already tracked in Today',
          ownerHint: 'Chief',
          dueHint: '',
          duplicateOfExisting: true,
        },
      ],
      transcriptTruncated: false,
    }
    const commitRes: MeetingCommitResult = {
      page: {
        id: 'session/2026-11-29-weekly-product-sync',
        kind: 'session',
        slug: '2026-11-29-weekly-product-sync',
        title: 'Weekly Product Sync',
        summary: summaryRes.summary,
        tags: summaryRes.tags,
        body: '## Overview\n\nAligned on Friday v2 launch.',
        sourceTainted: false,
        updatedBy: 'operator',
        version: 1,
        createdAt: 1000,
        updatedAt: 1000,
      },
      todosCreated: [
        {
          id: 'todo-1',
          title: 'Audit competitor pricing',
          detail: 'Compare top 3 tiers · Thursday\nWiki: [[session/2026-11-29-weekly-product-sync]]',
          status: 'open',
          ownerBotId: 'scout',
          sourceThreadId: null,
          origin: 'auto',
          tainted: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'todo-2',
          title: 'Book launch room',
          detail: 'Wiki: [[session/2026-11-29-weekly-product-sync]]',
          status: 'open',
          ownerBotId: 'chief',
          sourceThreadId: null,
          origin: 'auto',
          tainted: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      todosSkippedDuplicate: 1,
    }

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })
      if (method === 'GET' && url === '/api/meetings/capabilities') return jsonResponse(BASE_CAPABILITIES)
      if (method === 'POST' && url === '/api/meetings/transcribe') return jsonResponse(transcribeRes)
      if (method === 'POST' && url === '/api/meetings/summarize') return jsonResponse(summaryRes)
      if (method === 'POST' && url === '/api/meetings/commit') return jsonResponse(commitRes, 201)
      return jsonResponse({ error: 'not found' }, 404)
    }))

    render(
      <MeetingNotesDialog
        roster={ROSTER}
        onOpenWikiPage={onOpenWikiPage}
        onCommitted={onCommitted}
        onClose={() => {}}
      />,
    )

    // Switch to Paste text mode
    await userEvent.click(await screen.findByRole('tab', { name: 'Paste text' }))
    await userEvent.type(
      screen.getByLabelText('Transcript or meeting notes'),
      'Alice: Let us launch v2 on Friday. Scout will audit pricing.',
    )
    await userEvent.type(screen.getByLabelText('Title hint (optional)'), 'Product Sync')

    await userEvent.click(screen.getByRole('button', { name: 'Transcribe & summarize' }))

    // Step 2: Review form populated from summary draft
    expect(await screen.findByLabelText('Meeting title')).toHaveValue('Weekly Product Sync')
    expect(screen.getByLabelText('Summary')).toHaveValue('Aligned on Friday v2 launch and pricing audit.')
    expect(screen.getByText('Possible duplicate')).toBeInTheDocument()

    // Non-duplicate to-do checked by default; duplicate unchecked by default
    const auditCheck = screen.getByRole('checkbox', { name: 'Audit competitor pricing' })
    const dupCheck = screen.getByRole('checkbox', { name: 'Send weekly status email' })
    expect(auditCheck).toBeChecked()
    expect(dupCheck).not.toBeChecked()

    // Add a manual to-do row and assign Chief
    await userEvent.click(screen.getByRole('button', { name: 'Add to-do' }))
    const titleInputs = screen.getAllByPlaceholderText('Action item title…')
    await userEvent.type(titleInputs[2]!, 'Book launch room')
    const ownerSelects = screen.getAllByLabelText('Owner')
    expect(ownerSelects[0]).toHaveValue('scout')
    await userEvent.selectOptions(ownerSelects[2]!, 'chief')

    await userEvent.click(screen.getByRole('button', { name: 'Save to Wiki & Today' }))

    // Step 3: Done view
    expect(await screen.findByText('Meeting notes saved')).toBeInTheDocument()
    expect(screen.getByText('session/2026-11-29-weekly-product-sync')).toBeInTheDocument()
    expect(screen.getByText('Added 2 to-dos to Today.')).toBeInTheDocument()
    expect(screen.getByText('Skipped 1 duplicate to-do(s).')).toBeInTheDocument()
    expect(onCommitted).toHaveBeenCalledWith(commitRes)

    const commitCall = calls.find((c) => c.url === '/api/meetings/commit')
    expect(commitCall?.body).toMatchObject({
      title: 'Weekly Product Sync',
      meetingDate: '2026-11-29',
      participants: ['Alice', 'Scout'],
      tags: ['product', 'launch'],
      todos: [
        { title: 'Audit competitor pricing', detail: 'Compare top 3 tiers · Thursday', ownerBotId: 'scout' },
        { title: 'Book launch room', ownerBotId: 'chief' },
      ],
    })

    await userEvent.click(screen.getByRole('button', { name: 'View in Wiki' }))
    expect(onOpenWikiPage).toHaveBeenCalledWith('session/2026-11-29-weekly-product-sync')
  })

  it('imports .srt subtitle files as text mode and enforces the client-side 20 MB audio limit', async () => {
    const calls: { method: string; url: string; body: unknown }[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })
      if (method === 'GET' && url === '/api/meetings/capabilities') return jsonResponse(BASE_CAPABILITIES)
      if (method === 'POST' && url === '/api/meetings/transcribe') {
        return jsonResponse({
          transcript: 'Speaker 1: Ship the milestone.',
          engine: 'text',
          format: 'srt',
          charCount: 30,
          truncated: false,
        })
      }
      if (method === 'POST' && url === '/api/meetings/summarize') {
        return jsonResponse({
          title: 'Subtitle Review',
          meetingDate: '2026-11-29',
          summary: 'Reviewed milestone.',
          participants: [],
          tags: [],
          keyPoints: ['Ship milestone'],
          decisions: [],
          openItems: [],
          todos: [],
          transcriptTruncated: false,
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }))

    const { container } = render(<MeetingNotesDialog roster={ROSTER} onClose={() => {}} />)

    await userEvent.click(await screen.findByRole('tab', { name: 'Import file' }))
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement

    // Oversized audio file is rejected client-side without hitting gateway
    const hugeAudio = new File(['x'], 'huge.mp3', { type: 'audio/mpeg' })
    Object.defineProperty(hugeAudio, 'size', { value: 21 * 1024 * 1024 })
    fireEvent.change(fileInput, { target: { files: [hugeAudio] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Audio file exceeds the 20 MB limit')
    expect(calls.some((c) => c.url === '/api/meetings/transcribe')).toBe(false)

    // Valid .srt subtitle file is sent with mode: 'text', format: 'srt'
    const srtContent = '1\n00:00:01,000 --> 00:00:04,000\nSpeaker 1: Ship the milestone.\n'
    const srtFile = new File([srtContent], 'standup.srt', { type: '' })
    fireEvent.change(fileInput, { target: { files: [srtFile] } })
    expect(await screen.findByText('standup.srt')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Transcribe & summarize' }))
    expect(await screen.findByLabelText('Meeting title')).toHaveValue('Subtitle Review')
    expect(calls).toContainEqual({
      method: 'POST',
      url: '/api/meetings/transcribe',
      body: { mode: 'text', text: srtContent, format: 'srt' },
    })
  })

  it('records audio with MediaRecorder, stops media tracks on stop and unmount, revokes object URLs, and transcribes audio', async () => {
    const trackStop = vi.fn()
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream
    const getUserMedia = vi.fn().mockResolvedValue(fakeStream)

    const recorders: FakeMediaRecorder[] = []
    class FakeMediaRecorder {
      static isTypeSupported = vi.fn((mime: string) => mime === 'audio/webm')
      state: 'inactive' | 'recording' | 'paused' = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((ev: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      constructor(public stream: MediaStream, _opts?: { mimeType?: string }) {
        recorders.push(this)
      }
      start() { this.state = 'recording' }
      pause() { this.state = 'paused' }
      resume() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: 'audio/webm' }) })
        this.onstop?.()
      }
    }

    const createObjectURL = vi.fn(() => 'blob:meeting-preview-1')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } })
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL)

    const calls: { method: string; url: string; body: unknown }[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })
      if (method === 'GET' && url === '/api/meetings/capabilities') return jsonResponse(BASE_CAPABILITIES)
      if (method === 'POST' && url === '/api/meetings/transcribe') {
        return jsonResponse({
          transcript: 'Recorded meeting voice note.',
          engine: 'api',
          format: 'webm',
          charCount: 28,
          truncated: false,
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }))

    const { unmount } = render(<MeetingNotesDialog roster={ROSTER} onClose={() => {}} />)

    const startBtn = await screen.findByRole('button', { name: 'Start recording' })
    await userEvent.click(startBtn)
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    expect(recorders[0]?.state).toBe('recording')

    // Pause and resume
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(screen.getByText('Paused')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }))
    expect(screen.getByText('Recording…')).toBeInTheDocument()

    // Stop recording -> stops mic track & shows preview
    await userEvent.click(screen.getByRole('button', { name: 'Stop recording' }))
    expect(trackStop).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(document.querySelector('audio.meeting-audio-preview')).toHaveAttribute('src', 'blob:meeting-preview-1')

    // Transcribe only sends base64 audio to /api/meetings/transcribe
    await userEvent.click(screen.getByRole('button', { name: 'Transcribe only' }))
    expect(await screen.findByDisplayValue('Recorded meeting voice note.')).toBeInTheDocument()
    expect(calls).toContainEqual(expect.objectContaining({
      method: 'POST',
      url: '/api/meetings/transcribe',
      body: expect.objectContaining({
        mode: 'api',
        source: 'stt',
        filename: 'meeting-recording.webm',
      }),
    }))

    // Start a second recording and unmount mid-recording -> revokes URL & stops mic track
    await userEvent.click(screen.getByRole('button', { name: 'Start recording' }))
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:meeting-preview-1')
    const stopsBeforeUnmount = trackStop.mock.calls.length
    await act(async () => { unmount() })
    expect(trackStop.mock.calls.length).toBeGreaterThan(stopsBeforeUnmount)
  })

  it('saves collapsible STT config while respecting environment-locked fields', async () => {
    const calls: { method: string; url: string; body: unknown }[] = []
    let caps: MeetingCapabilities = {
      ...BASE_CAPABILITIES,
      stt: {
        baseURL: '',
        model: 'whisper-large-v3',
        key: { set: false, masked: '', source: 'none' },
        locked: ['model'],
        configured: false,
      },
    }

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ method, url, body })
      if (method === 'GET' && url === '/api/meetings/capabilities') return jsonResponse(caps)
      if (method === 'PUT' && url === '/api/meetings/config') {
        const sent = body as { baseURL?: string; apiKey?: string }
        caps = {
          ...caps,
          stt: {
            baseURL: sent.baseURL ?? caps.stt.baseURL,
            model: caps.stt.model,
            key: { set: Boolean(sent.apiKey), masked: '****demo', source: sent.apiKey ? 'file' : 'none' },
            locked: ['model'],
            configured: Boolean(sent.baseURL),
          },
        }
        return jsonResponse({ stt: caps.stt })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }))

    render(<MeetingNotesDialog roster={ROSTER} onClose={() => {}} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Configure transcription service' }))
    const baseInput = screen.getByLabelText('Endpoint base URL')
    const modelInput = screen.getByLabelText(/Transcription model/)
    const keyInput = screen.getByLabelText('API key')

    // Locked model field is disabled
    expect(modelInput).toBeDisabled()
    expect(baseInput).toBeEnabled()

    await userEvent.type(baseInput, 'http://localhost:8000/v1')
    await userEvent.type(keyInput, 'demo-stt-key-placeholder')
    await userEvent.click(screen.getByRole('button', { name: 'Save service' }))

    expect(await screen.findByText('Transcription service settings saved.')).toBeInTheDocument()
    const putCall = calls.find((c) => c.method === 'PUT' && c.url === '/api/meetings/config')
    expect(putCall?.body).toEqual({
      baseURL: 'http://localhost:8000/v1',
      apiKey: 'demo-stt-key-placeholder',
    })
  })

  it('falls back cleanly to manual Step 2 in demo mode without calling /api/meetings/summarize', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/meetings/capabilities') {
        return jsonResponse({ ...BASE_CAPABILITIES, demoMode: true })
      }
      if (url === '/api/meetings/transcribe') {
        return jsonResponse({
          transcript: 'Demo meeting notes transcript.',
          engine: 'text',
          format: 'txt',
          charCount: 30,
          truncated: false,
        })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }))

    render(<MeetingNotesDialog roster={ROSTER} onClose={() => {}} />)

    expect(await screen.findByText(/Demo mode is active/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('tab', { name: 'Paste text' }))
    await userEvent.type(screen.getByLabelText('Transcript or meeting notes'), 'Demo meeting notes transcript.')
    await userEvent.type(screen.getByLabelText('Title hint (optional)'), 'Demo Kickoff')
    await userEvent.click(screen.getByRole('button', { name: 'Transcribe & summarize' }))

    // Lands straight in Step 2 with title hint and transcript prefilled
    expect(await screen.findByLabelText('Meeting title')).toHaveValue('Demo Kickoff')
    expect(screen.getByLabelText('Transcript excerpt')).toHaveValue('Demo meeting notes transcript.')
    expect(calls.some((c) => c.includes('/api/meetings/summarize'))).toBe(false)
  })

  it('shows unsupported notice on 404 and calls onSignedOut on 401', async () => {
    const onSignedOut = vi.fn()
    let status = 404

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'nope' }, status)))

    const { unmount } = render(
      <MeetingNotesDialog roster={ROSTER} onSignedOut={onSignedOut} onClose={() => {}} />,
    )
    expect(await screen.findByText(/Meeting notes are not supported by this gateway yet/)).toBeInTheDocument()
    unmount()

    status = 401
    render(<MeetingNotesDialog roster={ROSTER} onSignedOut={onSignedOut} onClose={() => {}} />)
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1))
  })
})
