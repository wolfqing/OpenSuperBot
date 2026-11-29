import type { Hono } from 'hono'
import { readBodyUpTo } from './body.js'
import type { Config } from './config.js'
import type { Db } from './db.js'
import type { Hub } from './hub.js'
import type { LLM } from './llm.js'
import {
  commitMeetingNotes,
  createMeetingConcurrencyState,
  getMeetingCapabilities,
  MAX_MEETING_AUDIO_REQUEST_BYTES,
  MeetingError,
  parseTranscriptText,
  summarizeMeetingTranscript,
  transcribeViaApi,
  transcribeViaLocalCli,
  updateMeetingSttConfig,
  type ExecFileLike,
  type LocalWhisperRuntime,
  type MeetingCommitInput,
  type MeetingErrorStatus,
  type MeetingTextFormat,
} from './meetings.js'
import { WikiConflictError, WikiValidationError } from './wiki/types.js'

const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024

export type MeetingsApiDeps = {
  db: Db
  dataDir: string
  hub?: Hub
  env: Record<string, string | undefined>
  startedWith?: Config
  getLlm: () => LLM
  now?: () => Date
  fetchImpl?: typeof fetch
  execFile?: ExecFileLike
  detectLocalCli?: () => LocalWhisperRuntime
  isStopping?: () => boolean
}

export type MountedMeetings = {
  stop(): Promise<void>
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

async function readJsonBodyBounded(
  body: ReadableStream<Uint8Array> | null,
  contentLengthHeader: string | undefined,
  maxBytes: number,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; kind: 'too_large' | 'bad_json' }> {
  if (Number(contentLengthHeader ?? 0) > maxBytes) {
    return { ok: false, kind: 'too_large' }
  }
  let raw: Buffer | null
  try {
    raw = await readBodyUpTo(body, maxBytes)
  } catch {
    return { ok: false, kind: 'bad_json' }
  }
  if (raw === null) {
    return { ok: false, kind: 'too_large' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    return { ok: false, kind: 'bad_json' }
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, kind: 'bad_json' }
  }
  return { ok: true, value: parsed }
}

function errorJson(err: MeetingError): {
  body: { error: string; code: string; fields?: Array<{ key: string; code: string }> }
  status: MeetingErrorStatus
} {
  return {
    body: {
      error: err.message,
      code: err.code,
      ...(err.fields ? { fields: err.fields } : {}),
    },
    status: err.status,
  }
}

export function mountMeetings(app: Hono, deps: MeetingsApiDeps): MountedMeetings {
  const { db, dataDir, hub, env, startedWith } = deps
  const clock = () => (deps.now ? deps.now().getTime() : Date.now())
  const concurrencyState = createMeetingConcurrencyState()
  const stopAbort = new AbortController()
  const activeJobs = new Set<Promise<void>>()

  const trackJob = <T>(fn: (signal: AbortSignal) => Promise<T>, reqSignal?: AbortSignal): Promise<T> => {
    const signal = reqSignal ? AbortSignal.any([stopAbort.signal, reqSignal]) : stopAbort.signal
    const run = fn(signal)
    const settled = run.then(
      () => {},
      () => {},
    )
    activeJobs.add(settled)
    void settled.finally(() => {
      activeJobs.delete(settled)
    })
    return run
  }

  app.get('/api/meetings/capabilities', (c) => {
    const capabilities = getMeetingCapabilities({
      db,
      dataDir,
      env,
      ...(startedWith ? { startedWith } : {}),
      demoMode: deps.getLlm().isStub === true,
      ...(deps.detectLocalCli ? { detectLocalCli: deps.detectLocalCli } : {}),
    })
    return c.json(capabilities)
  })

  app.put('/api/meetings/config', async (c) => {
    const parsed = await readJsonBodyBounded(
      c.req.raw.body,
      c.req.header('content-length'),
      MAX_JSON_BODY_BYTES,
    )
    if (!parsed.ok) {
      return c.json(
        {
          error: parsed.kind === 'too_large' ? 'Request body too large.' : 'Invalid JSON request body.',
          code: 'invalid_stt_config',
        },
        parsed.kind === 'too_large' ? 413 : 400,
      )
    }

    try {
      const stt = updateMeetingSttConfig(db, dataDir, env, parsed.value, { now: clock() })
      return c.json({ stt })
    } catch (err) {
      if (err instanceof MeetingError) {
        const res = errorJson(err)
        return c.json(res.body, res.status)
      }
      throw err
    }
  })

  app.post('/api/meetings/transcribe', async (c) => {
    if (deps.isStopping?.() || stopAbort.signal.aborted) {
      return c.json({ error: 'Gateway is shutting down.', code: 'stt_provider_error' }, 503)
    }

    const parsed = await readJsonBodyBounded(
      c.req.raw.body,
      c.req.header('content-length'),
      MAX_MEETING_AUDIO_REQUEST_BYTES,
    )
    if (!parsed.ok) {
      if (parsed.kind === 'too_large') {
        return c.json(
          { error: 'Audio request payload exceeds 20 MiB limit.', code: 'audio_too_large' },
          413,
        )
      }
      return c.json(
        { error: 'Invalid JSON request body.', code: 'invalid_audio_base64' },
        400,
      )
    }

    const body = parsed.value
    const mode = body.mode

    if (mode === 'text') {
      if (typeof body.text !== 'string') {
        return c.json({ error: 'Transcript text is required.', code: 'empty_transcript' }, 400)
      }
      let format: MeetingTextFormat = 'txt'
      if (body.format !== undefined && body.format !== null && body.format !== '') {
        if (body.format !== 'txt' && body.format !== 'srt' && body.format !== 'vtt') {
          return c.json(
            { error: 'Unsupported text format; expected txt, srt, or vtt.', code: 'unsupported_audio_format' },
            400,
          )
        }
        format = body.format
      }
      const res = parseTranscriptText(body.text, format)
      if (!res.transcript) {
        return c.json({ error: 'Transcript text is empty after parsing.', code: 'empty_transcript' }, 400)
      }
      return c.json({
        transcript: res.transcript,
        engine: 'text' as const,
        format: res.format,
        charCount: res.charCount,
        truncated: res.truncated,
      })
    }

    if (mode === 'api') {
      try {
        const source = body.source === 'connection' ? 'connection' : body.source === undefined || body.source === 'stt' ? 'stt' : null
        if (source === null) {
          return c.json({ error: 'Invalid transcription source.', code: 'stt_not_configured' }, 400)
        }
        const result = await trackJob(
          (signal) =>
            transcribeViaApi(
              {
                audioBase64: body.audioBase64,
                ...(typeof body.filename === 'string' ? { filename: body.filename } : {}),
                ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
                language: body.language,
                source,
                ...(typeof body.connectionId === 'string' ? { connectionId: body.connectionId } : {}),
              },
              {
                db,
                dataDir,
                env,
                ...(startedWith ? { startedWith } : {}),
                ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
                signal,
              },
            ),
          c.req.raw?.signal,
        )
        return c.json(result)
      } catch (err) {
        if (err instanceof MeetingError) {
          const res = errorJson(err)
          return c.json(res.body, res.status)
        }
        throw err
      }
    }

    if (mode === 'local_cli') {
      try {
        const result = await trackJob(
          (signal) =>
            transcribeViaLocalCli(
              {
                audioBase64: body.audioBase64,
                ...(typeof body.filename === 'string' ? { filename: body.filename } : {}),
                ...(typeof body.mimeType === 'string' ? { mimeType: body.mimeType } : {}),
                language: body.language,
              },
              {
                env,
                ...(deps.execFile ? { execFile: deps.execFile } : {}),
                ...(deps.detectLocalCli ? { detectLocalCli: deps.detectLocalCli } : {}),
                state: concurrencyState,
                signal,
              },
            ),
          c.req.raw?.signal,
        )
        return c.json(result)
      } catch (err) {
        if (err instanceof MeetingError) {
          const res = errorJson(err)
          return c.json(res.body, res.status)
        }
        throw err
      }
    }

    return c.json(
      { error: 'Unsupported transcription mode; expected text, api, or local_cli.', code: 'unsupported_audio_format' },
      400,
    )
  })

  app.post('/api/meetings/summarize', async (c) => {
    if (deps.isStopping?.() || stopAbort.signal.aborted) {
      return c.json({ error: 'Gateway is shutting down.', code: 'meeting_summarize_failed' }, 503)
    }

    const parsed = await readJsonBodyBounded(
      c.req.raw.body,
      c.req.header('content-length'),
      MAX_JSON_BODY_BYTES,
    )
    if (!parsed.ok) {
      return c.json(
        {
          error: parsed.kind === 'too_large' ? 'Transcript request too large.' : 'Invalid JSON request body.',
          code: 'empty_transcript',
        },
        parsed.kind === 'too_large' ? 413 : 400,
      )
    }

    try {
      const draft = await trackJob(
        (signal) =>
          summarizeMeetingTranscript(
            {
              transcript: parsed.value.transcript,
              titleHint: parsed.value.titleHint,
              meetingDate: parsed.value.meetingDate,
              languageHint: parsed.value.languageHint,
            },
            {
              db,
              llm: deps.getLlm(),
              now: clock(),
              signal,
              state: concurrencyState,
            },
          ),
        c.req.raw?.signal,
      )
      return c.json(draft)
    } catch (err) {
      if (err instanceof MeetingError) {
        const res = errorJson(err)
        return c.json(res.body, res.status)
      }
      throw err
    }
  })

  app.post('/api/meetings/commit', async (c) => {
    const parsed = await readJsonBodyBounded(
      c.req.raw.body,
      c.req.header('content-length'),
      MAX_JSON_BODY_BYTES,
    )
    if (!parsed.ok) {
      return c.json(
        {
          error: parsed.kind === 'too_large' ? 'Meeting commit payload too large.' : 'Invalid JSON request body.',
          code: 'invalid_meeting_commit',
        },
        parsed.kind === 'too_large' ? 413 : 400,
      )
    }

    try {
      const result = commitMeetingNotes(parsed.value as unknown as MeetingCommitInput, {
        db,
        dataDir,
        ...(hub ? { hub } : {}),
        now: clock(),
      })
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof MeetingError) {
        const res = errorJson(err)
        return c.json(res.body, res.status)
      }
      if (err instanceof WikiValidationError) {
        return c.json({ error: err.message, code: 'invalid_meeting_commit' }, 400)
      }
      if (err instanceof WikiConflictError) {
        return c.json({ error: err.message, code: 'invalid_meeting_commit' }, 409)
      }
      throw err
    }
  })

  return {
    stop: () => {
      stopAbort.abort()
      return Promise.all(activeJobs).then(() => {})
    },
  }
}
