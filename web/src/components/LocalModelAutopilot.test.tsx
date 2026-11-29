import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider, makeT } from '../i18n'
import type { HardwareAutopilotReport } from '../types'
import { LocalModelAutopilot, formatHardwareSpec } from './LocalModelAutopilot'

function makeReport(overrides: Partial<HardwareAutopilotReport> = {}): HardwareAutopilotReport {
  return {
    detectedAt: '2026-11-29T12:00:00.000Z',
    hardware: {
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M4 Pro',
      cpuCores: 14,
      totalRamGiB: 36,
      memoryKind: 'unified',
      effectiveVramGiB: 27,
      gpus: [{ name: 'Apple M4 Pro', vendor: 'apple', vramGiB: null, unified: true }],
    },
    ollama: {
      status: 'running',
      origin: 'http://localhost:11434',
      version: '0.13.1',
      versionWarning: null,
      installedModels: [
        { name: 'qwen3-vl:8b', sizeBytes: 6_100_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
        { name: 'llama3.2:3b', sizeBytes: 2_000_000_000, parameterSize: '3B', quantization: 'Q4_K_M', family: 'llama' },
      ],
    },
    recommendation: {
      tier: 'high',
      preferCloud: false,
      recommendedConcurrency: 2,
      primaryModelId: 'qwen3-vl:8b',
      models: [
        {
          id: 'qwen3:30b-a3b',
          role: 'primary',
          vision: false,
          approxSizeGiB: 19,
          installed: false,
          installedName: null,
          pullCommand: 'ollama pull qwen3:30b-a3b',
          reasonCode: 'fast_moe_tools',
        },
        {
          id: 'qwen3-vl:8b',
          role: 'vision',
          vision: true,
          approxSizeGiB: 6.1,
          installed: true,
          installedName: 'qwen3-vl:8b',
          pullCommand: 'ollama pull qwen3-vl:8b',
          reasonCode: 'balanced_vision_tools',
        },
      ],
    },
    localLlm: {
      currentConcurrency: 1,
      locked: false,
    },
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('formatHardwareSpec', () => {
  it('formats unified memory, single GPU, multi-GPU, and CPU-only hosts in English and Chinese', () => {
    const en = makeT('en')
    const zh = makeT('zh-CN')

    expect(formatHardwareSpec({
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M4 Pro',
      cpuCores: 14,
      totalRamGiB: 36,
      memoryKind: 'unified',
      effectiveVramGiB: 27,
      gpus: [{ name: 'Apple M4 Pro', vendor: 'apple', vramGiB: null, unified: true }],
    }, en)).toBe('Apple M4 Pro · 36 GB unified memory')

    expect(formatHardwareSpec({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'AMD Ryzen 9',
      cpuCores: 16,
      totalRamGiB: 64,
      memoryKind: 'discrete_gpu',
      effectiveVramGiB: 24,
      gpus: [{ name: 'NVIDIA RTX 4090', vendor: 'nvidia', vramGiB: 24, unified: false }],
    }, en)).toBe('NVIDIA RTX 4090 · 24 GB VRAM')

    expect(formatHardwareSpec({
      platform: 'linux',
      arch: 'x64',
      cpuModel: 'EPYC',
      cpuCores: 32,
      totalRamGiB: 128,
      memoryKind: 'discrete_gpu',
      effectiveVramGiB: 48,
      gpus: [
        { name: 'NVIDIA RTX 3090', vendor: 'nvidia', vramGiB: 24, unified: false },
        { name: 'NVIDIA RTX 3090', vendor: 'nvidia', vramGiB: 24, unified: false },
      ],
    }, zh)).toBe('NVIDIA RTX 3090 ×2 · 共 48 GB 显存')

    expect(formatHardwareSpec({
      platform: 'linux',
      arch: 'x64',
      cpuModel: '',
      cpuCores: 8,
      totalRamGiB: 16,
      memoryKind: 'cpu_only',
      effectiveVramGiB: null,
      gpus: [],
    }, en)).toBe('CPU · 16 GB RAM')
  })
})

describe('LocalModelAutopilot', () => {
  it('renders hardware summary, tier badge, running Ollama status, recommended models, and other installed chips', async () => {
    const report = makeReport({
      ollama: {
        status: 'running',
        origin: 'http://localhost:11434',
        version: '0.13.1',
        versionWarning: null,
        installedModels: [
          { name: 'qwen3-vl:8b', sizeBytes: 6_100_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
          ...Array.from({ length: 10 }, (_, idx) => ({
            name: `custom-model-${idx + 1}:latest`,
            sizeBytes: 1_000_000_000,
            parameterSize: '3B',
            quantization: 'Q4_K_M',
            family: 'llama',
          })),
        ],
      },
    })
    const fetchMock = vi.fn(async () => jsonResponse(report))
    vi.stubGlobal('fetch', fetchMock)

    const onReport = vi.fn()
    const onSelectModel = vi.fn()
    const user = userEvent.setup()

    render(
      <I18nProvider lang="en">
        <LocalModelAutopilot
          mode="wizard"
          baseURL="http://localhost:11434/v1"
          selectedModel="qwen3-vl:8b"
          onReport={onReport}
          onSelectModel={onSelectModel}
        />
      </I18nProvider>,
    )

    expect(await screen.findByText('Apple M4 Pro · 36 GB unified memory')).toBeInTheDocument()
    expect(screen.getByText('High-end local')).toBeInTheDocument()
    expect(screen.getByText('Local Ollama 0.13.1 running · 11 installed')).toBeInTheDocument()
    expect(screen.getByText('Recommended local concurrency: 2')).toBeInTheDocument()
    expect(screen.getByText('Installed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Selected' })).toBeInTheDocument()
    expect(screen.getByText('+2 more')).toBeInTheDocument()
    expect(onReport).toHaveBeenCalledWith(report)

    // Clicking uninstalled recommended model passes (id, vision=false)
    await user.click(screen.getByRole('button', { name: 'Use' }))
    expect(onSelectModel).toHaveBeenCalledWith('qwen3:30b-a3b', false)

    // Clicking installed recommended model passes (installedName, vision=true)
    await user.click(screen.getByRole('button', { name: 'Selected' }))
    expect(onSelectModel).toHaveBeenCalledWith('qwen3-vl:8b', true)

    // Clicking an "other installed" chip passes (name, undefined)
    await user.click(screen.getByRole('button', { name: 'custom-model-1:latest' }))
    expect(onSelectModel).toHaveBeenCalledWith('custom-model-1:latest', undefined)
    expect(screen.queryByRole('button', { name: 'custom-model-9:latest' })).toBeNull()
  })

  it('shows version warning (< 0.12.7), unreachable state, remote_skipped state, and preferCloud callout', async () => {
    const reports: HardwareAutopilotReport[] = [
      makeReport({
        ollama: {
          status: 'running',
          origin: 'http://localhost:11434',
          version: '0.12.5',
          versionWarning: 'upgrade_for_vision_tools',
          installedModels: [],
        },
        recommendation: {
          tier: 'cloud_recommended',
          preferCloud: true,
          recommendedConcurrency: 1,
          primaryModelId: 'qwen3:4b',
          models: [
            {
              id: 'qwen3:4b',
              role: 'primary',
              vision: false,
              approxSizeGiB: 2.6,
              installed: false,
              installedName: null,
              pullCommand: 'ollama pull qwen3:4b',
              reasonCode: 'lightweight_fallback',
            },
          ],
        },
      }),
      makeReport({
        ollama: {
          status: 'unreachable',
          origin: 'http://localhost:11434',
          version: null,
          versionWarning: null,
          installedModels: [],
        },
      }),
      makeReport({
        ollama: {
          status: 'remote_skipped',
          origin: null,
          version: null,
          versionWarning: null,
          installedModels: [],
        },
      }),
    ]

    let idx = 0
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(reports[idx++]!)))

    const { unmount } = render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="compact" baseURL="http://localhost:11434/v1" />
      </I18nProvider>,
    )

    expect(await screen.findByText(/Ollama 0\.12\.5 is older than 0\.12\.7/)).toBeInTheDocument()
    expect(screen.getByText(/This machine will feel much faster with a cloud API/)).toBeInTheDocument()
    expect(screen.getByText('Cloud API recommended')).toBeInTheDocument()
    unmount()

    const view2 = render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="compact" baseURL="http://localhost:11434/v1" />
      </I18nProvider>,
    )
    expect(await screen.findByText(/Local Ollama was not detected/)).toBeInTheDocument()
    view2.unmount()

    render(
      <I18nProvider lang="zh-CN">
        <LocalModelAutopilot mode="compact" baseURL="http://192.168.1.50:11434/v1" />
      </I18nProvider>,
    )
    expect(await screen.findByText(/当前地址非本机回环/)).toBeInTheDocument()
  })

  it('copies pull command when clipboard works and shows inline code fallback when clipboard fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(makeReport())))
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const user = userEvent.setup()
    render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="wizard" />
      </I18nProvider>,
    )

    // Note: userEvent.setup() overrides navigator.clipboard in jsdom, so re-stub after setup
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const copyBtn = await screen.findByRole('button', { name: 'Copy pull command' })
    await user.click(copyBtn)
    expect(writeText).toHaveBeenCalledWith('ollama pull qwen3:30b-a3b')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()

    // Simulate clipboard failure -> inline selectable fallback command appears
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => { throw new Error('denied') }) },
      configurable: true,
    })
    await user.click(screen.getByRole('button', { name: 'Copied' }))
    expect(await screen.findByText('Run in terminal:')).toBeInTheDocument()
    expect(screen.getByText('ollama pull qwen3:30b-a3b')).toBeInTheDocument()
  })

  it('triggers immediate refresh=1 on Re-check, silently hides on 404, retries on 500, and calls onSignedOut on 401', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'temporary' }, 500))
      .mockResolvedValueOnce(jsonResponse(makeReport()))
      .mockResolvedValueOnce(jsonResponse(makeReport()))
    vi.stubGlobal('fetch', fetchMock)

    const onReport = vi.fn()
    const user = userEvent.setup()

    const { unmount } = render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="wizard" baseURL="http://localhost:11434/v1" onReport={onReport} />
      </I18nProvider>,
    )

    expect(await screen.findByText(/Could not detect local hardware right now/)).toBeInTheDocument()
    expect(onReport).toHaveBeenLastCalledWith(null)

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Apple M4 Pro · 36 GB unified memory')).toBeInTheDocument()
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1&refresh=1')

    await user.click(screen.getByRole('button', { name: 'Re-check' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(fetchMock.mock.calls[2]![0]).toBe('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11434%2Fv1&refresh=1')
    unmount()

    // 404 renders null silently
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'not found' }, 404)))
    const onReport404 = vi.fn()
    const view404 = render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="wizard" onReport={onReport404} />
      </I18nProvider>,
    )
    await waitFor(() => expect(onReport404).toHaveBeenCalledWith(null))
    expect(view404.container.firstChild).toBeNull()
    view404.unmount()

    // 401 calls onSignedOut
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })))
    const onSignedOut = vi.fn()
    render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="wizard" onSignedOut={onSignedOut} />
      </I18nProvider>,
    )
    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1))
  })

  it('debounces baseURL updates and aborts in-flight requests on unmount', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    let resolveFirst!: (res: Response) => void
    let resolveSecond!: (res: Response) => void
    const fetchMock = vi.fn((_path: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      if (signals.length === 1) {
        return new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      return new Promise<Response>((resolve) => { resolveSecond = resolve })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { rerender, unmount } = render(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="compact" baseURL="http://localhost:11434/v1" />
      </I18nProvider>,
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(signals[0]!.aborted).toBe(false)

    // Typing a new baseURL aborts the superseded first request and debounces by 300ms
    rerender(
      <I18nProvider lang="en">
        <LocalModelAutopilot mode="compact" baseURL="http://localhost:11435/v1" />
      </I18nProvider>,
    )
    expect(signals[0]!.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/hardware/autopilot?baseURL=http%3A%2F%2Flocalhost%3A11435%2Fv1')
    expect(signals[1]!.aborted).toBe(false)

    // Unmount aborts the in-flight second request; late responses do not crash
    unmount()
    expect(signals[1]!.aborted).toBe(true)
    resolveFirst(jsonResponse(makeReport()))
    resolveSecond(jsonResponse(makeReport()))
  })
})
