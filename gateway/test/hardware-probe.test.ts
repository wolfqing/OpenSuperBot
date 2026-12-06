import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import {
  createHardwareAutopilot,
  isOllamaVersionBelow,
  parseOllamaVersion,
  probeHostHardware,
  probeLocalOllama,
  recommendLocalModels,
  resolveLoopbackOllamaOrigin,
  type HardwareProbeExecFile,
  type HardwareSummary,
  type OllamaProbeResult,
} from '../src/hardware-probe.js'

const GiB = 1024 ** 3

function makeHardware(overrides: Partial<HardwareSummary> = {}): HardwareSummary {
  return {
    platform: 'darwin',
    arch: 'arm64',
    cpuModel: 'Apple M3 Pro',
    cpuCores: 12,
    totalRamGiB: 16,
    memoryKind: 'unified',
    effectiveVramGiB: 12,
    gpus: [{ name: 'Apple M3 Pro', vendor: 'apple', vramGiB: null, unified: true }],
    ...overrides,
  }
}

function makeOllama(overrides: Partial<OllamaProbeResult> = {}): OllamaProbeResult {
  return {
    status: 'running',
    origin: 'http://localhost:11434',
    version: '0.12.7',
    versionWarning: null,
    installedModels: [],
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

describe('parseOllamaVersion & isOllamaVersionBelow', () => {
  it('parses standard, v-prefixed, prerelease, and 2-part versions', () => {
    expect(parseOllamaVersion('0.12.7')).toEqual([0, 12, 7])
    expect(parseOllamaVersion('v0.13.0-rc1')).toEqual([0, 13, 0])
    expect(parseOllamaVersion('0.12.6+build42')).toEqual([0, 12, 6])
    expect(parseOllamaVersion('0.12')).toEqual([0, 12, 0])
    expect(parseOllamaVersion('  1.2.3  ')).toEqual([1, 2, 3])
  })

  it('returns null for non-string, overlong, control-char, or malformed versions', () => {
    for (const bad of [
      null,
      undefined,
      123,
      '',
      'abc',
      '0.12.7foo',
      'latest',
      'InternalAdmin 2.1 (prod-secret)',
      '0.12.7-<script>alert(1)</script>',
      '0.12.7-foo(bar)',
      '0.12.7 (prod)',
      '0.12.7-',
      '0.12.7+',
      `0.12.7-${'a'.repeat(33)}`,
      `0.12.7-${'a'.repeat(42)}`,
      '0.12.7\n',
      '0.12.7\r\n',
      '\u00000.12.7',
      '0.12.7\u0085',
    ]) {
      expect(parseOllamaVersion(bad), String(bad)).toBeNull()
    }
  })

  it('compares against minimum [0, 12, 7]', () => {
    expect(isOllamaVersionBelow('0.12.6', [0, 12, 7])).toBe(true)
    expect(isOllamaVersionBelow('0.11.9', [0, 12, 7])).toBe(true)
    expect(isOllamaVersionBelow('0.12', [0, 12, 7])).toBe(true)
    expect(isOllamaVersionBelow('0.12.7', [0, 12, 7])).toBe(false)
    expect(isOllamaVersionBelow('0.12.8', [0, 12, 7])).toBe(false)
    expect(isOllamaVersionBelow('v0.13.0-rc1', [0, 12, 7])).toBe(false)
    expect(isOllamaVersionBelow('1.0.0', [0, 12, 7])).toBe(false)
    expect(isOllamaVersionBelow(null, [0, 12, 7])).toBe(false)
    expect(isOllamaVersionBelow('unknown', [0, 12, 7])).toBe(false)
  })
})

describe('resolveLoopbackOllamaOrigin', () => {
  it('defaults to http://localhost:11434 when baseURL and OLLAMA_HOST are absent or blank', () => {
    expect(resolveLoopbackOllamaOrigin({})).toEqual({ kind: 'loopback', origin: 'http://localhost:11434' })
    expect(resolveLoopbackOllamaOrigin({ baseURL: '' })).toEqual({ kind: 'loopback', origin: 'http://localhost:11434' })
    expect(resolveLoopbackOllamaOrigin({ baseURL: '   ' })).toEqual({ kind: 'loopback', origin: 'http://localhost:11434' })
  })

  it('allows strict loopback and container host aliases and strips path/query/hash', () => {
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://localhost:11434/v1?x=1#hash' })).toEqual({
      kind: 'loopback',
      origin: 'http://localhost:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'https://localhost:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'https://localhost:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://127.0.0.1:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://127.0.1.9:11435/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.1.9:11435',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://0.0.0.0:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::1]:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://[::1]:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::]:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::ffff:127.0.0.1]:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::ffff:7f00:1]:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::ffff:0.0.0.0]:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://host.docker.internal:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://host.docker.internal:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://host.containers.internal:11434/v1' })).toEqual({
      kind: 'loopback',
      origin: 'http://host.containers.internal:11434',
    })
  })

  it('returns remote_skipped for metadata, LAN, link-local, ULA, .local, .localhost subdomains, and public hosts', () => {
    const remoteUrls = [
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]:11434/v1',
      'http://[::ffff:a9fe:a9fe]:11434/v1',
      'http://[fe80::1]:11434/v1',
      'http://[fc00::1]:11434/v1',
      'http://[fd12:3456::1]:11434/v1',
      'http://192.168.1.50:11434/v1',
      'http://10.0.0.1:11434/v1',
      'http://172.16.0.1:11434/v1',
      'http://172.31.255.254:11434/v1',
      'https://evil.com/v1',
      'http://mac-studio.local:11434/v1',
      'http://evil.localhost:11434/v1',
    ]
    for (const baseURL of remoteUrls) {
      expect(resolveLoopbackOllamaOrigin({ baseURL }), baseURL).toEqual({ kind: 'remote_skipped' })
    }
  })

  it('returns invalid for malformed, overlong, non-http(s), control-char, port-0, or userinfo URLs', () => {
    const invalidUrls = [
      'http://user:pass@localhost:11434/v1',
      'http://user@localhost:11434/v1',
      'http://:pass@localhost:11434/v1',
      'http://@localhost:11434/v1',
      'http://evil.com\\@localhost:11434/v1',
      'ftp://localhost:11434',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://localhost:11434\nX-Inject: 1',
      'http://localhost:11434\u0000',
      `http://localhost:11434/${'a'.repeat(2050)}`,
      'not-a-url',
      'http:localhost:11434',
      'http://localhost:0/v1',
      'http://127.0.0.1:0/v1',
      'http://[::1]:0/v1',
      'http://0.0.0.0:0/v1',
    ]
    for (const baseURL of invalidUrls) {
      expect(resolveLoopbackOllamaOrigin({ baseURL }), baseURL).toEqual({ kind: 'invalid' })
    }
  })

  it('handles URL canonicalization and SSRF edge cases (decimal/octal/hex/short IPv4, IPv6 forms, trailing dot, case)', () => {
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://2130706433:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://0177.0.0.1:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://127.1:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://0x7f000001:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://0:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://2852039166:11434' })).toEqual({
      kind: 'remote_skipped',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[0:0:0:0:0:0:0:1]:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://[::1]:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::ffff:0:127.0.0.1]:11434' })).toEqual({
      kind: 'remote_skipped',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://[::1%25eth0]:11434' })).toEqual({
      kind: 'invalid',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://localhost.:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://localhost:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ baseURL: 'http://LOCALHOST:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://localhost:11434',
    })
  })

  it('normalizes valid loopback OLLAMA_HOST values and safely falls back on non-loopback or bad values', () => {
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: '0.0.0.0:11434' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: '0.0.0.0' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: ':11435' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11435',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: '127.0.0.1' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: 'http://[::]:11436' })).toEqual({
      kind: 'loopback',
      origin: 'http://127.0.0.1:11436',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: '::1' })).toEqual({
      kind: 'loopback',
      origin: 'http://[::1]:11434',
    })
    expect(resolveLoopbackOllamaOrigin({ ollamaHost: '[::1]:11437' })).toEqual({
      kind: 'loopback',
      origin: 'http://[::1]:11437',
    })

    // Non-loopback or invalid OLLAMA_HOST falls back silently to http://localhost:11434
    for (const badHost of [
      'http://192.168.1.50:11434',
      'http://169.254.169.254',
      'http://user:pass@127.0.0.1:11434',
      ':0',
      ':99999',
      '127.0.0.1\n',
      'a'.repeat(600),
    ]) {
      expect(resolveLoopbackOllamaOrigin({ ollamaHost: badHost }), badHost).toEqual({
        kind: 'loopback',
        origin: 'http://localhost:11434',
      })
    }
  })
})

describe('probeHostHardware', () => {
  it('detects Apple Silicon unified memory across RAM sizes and falls back to sysctl when cpuModel is generic', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => ({ stdout: 'Apple M3 Max\n' }))
    const hw = await probeHostHardware({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 36 * GiB,
      cpus: () => Array.from({ length: 14 }, () => ({ model: 'VirtualApple' })),
      execFile,
    })

    expect(execFile).toHaveBeenCalledTimes(1)
    expect(execFile).toHaveBeenCalledWith(
      '/usr/sbin/sysctl',
      ['-n', 'machdep.cpu.brand_string'],
      expect.objectContaining({
        timeout: 2000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { PATH: '/usr/sbin:/usr/bin:/bin' },
      }),
    )
    expect(hw).toEqual({
      platform: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M3 Max',
      cpuCores: 14,
      totalRamGiB: 36,
      memoryKind: 'unified',
      effectiveVramGiB: 27,
      gpus: [{ name: 'Apple M3 Max', vendor: 'apple', vramGiB: null, unified: true }],
    })
  })

  it('skips sysctl when Apple Silicon cpuModel is already specific, and survives sysctl failures', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => {
      throw new Error('sysctl failed')
    })
    const specific = await probeHostHardware({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 64 * GiB,
      cpus: () => [{ model: 'Apple M2 Ultra' }],
      execFile,
    })
    expect(execFile).not.toHaveBeenCalled()
    expect(specific.effectiveVramGiB).toBe(48)
    expect(specific.gpus[0]?.name).toBe('Apple M2 Ultra')

    const genericFail = await probeHostHardware({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 8 * GiB,
      cpus: () => [{ model: '' }],
      execFile,
    })
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(genericFail.effectiveVramGiB).toBe(6)
    expect(genericFail.gpus[0]?.name).toBe('Apple Silicon')
  })

  it('classifies Intel macOS as cpu_only without invoking child processes', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => ({ stdout: '' }))
    const hw = await probeHostHardware({
      platform: 'darwin',
      arch: 'x64',
      totalmem: () => 16 * GiB,
      cpus: () => Array.from({ length: 8 }, () => ({ model: 'Intel(R) Core(TM) i9-9880H' })),
      execFile,
    })
    expect(execFile).not.toHaveBeenCalled()
    expect(hw.memoryKind).toBe('cpu_only')
    expect(hw.effectiveVramGiB).toBeNull()
    expect(hw.gpus).toEqual([])
  })

  it('parses Linux NVIDIA single & multi-GPU output, ignores invalid lines, and caps at 16 GPUs', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => ({
      stdout: [
        'NVIDIA GeForce RTX 4090, 24564',
        'Bad Line Without Comma',
        'Broken GPU, 0',
        'Negative GPU, -1024',
        'NaN GPU, N/A',
        'NVIDIA GeForce RTX 4090, 24564',
      ].join('\n'),
    }))
    const hw = await probeHostHardware({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 64 * GiB,
      cpus: () => Array.from({ length: 16 }, () => ({ model: 'AMD Ryzen 9 7950X' })),
      execFile,
    })
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(execFile).toHaveBeenCalledWith(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      expect.objectContaining({
        env: { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/lib/wsl/lib' },
      }),
    )
    expect(hw.memoryKind).toBe('discrete_gpu')
    expect(hw.gpus).toEqual([
      { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, unified: false },
      { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', vramGiB: 24, unified: false },
    ])
    expect(hw.effectiveVramGiB).toBe(48)

    // Verify 16-GPU cap
    const manyExec = vi.fn<HardwareProbeExecFile>(async () => ({
      stdout: Array.from({ length: 20 }, (_, i) => `NVIDIA A100 #${i}, 8192`).join('\n'),
    }))
    const capped = await probeHostHardware({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 256 * GiB,
      cpus: () => [{ model: 'EPYC' }],
      execFile: manyExec,
    })
    expect(capped.gpus).toHaveLength(16)
    expect(capped.effectiveVramGiB).toBe(128)
  })

  it('passes minimal env without secrets on Windows NVIDIA detection', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => ({
      stdout: 'NVIDIA GeForce RTX 4060, 8192\r\n',
    }))
    const hw = await probeHostHardware({
      platform: 'win32',
      arch: 'x64',
      totalmem: () => 32 * GiB,
      cpus: () => [{ model: 'Intel Core i7-14700K' }],
      env: {
        SystemRoot: 'C:\\Windows',
        Path: 'C:\\Windows\\System32;C:\\Program Files\\NVIDIA Corporation\\NVSMI',
        OPENSUPERBOT_API_KEY: 'dummy-api-key-value',
      },
      execFile,
    })
    expect(hw.memoryKind).toBe('discrete_gpu')
    expect(hw.effectiveVramGiB).toBe(8)
    const passedEnv = execFile.mock.calls[0]![2].env!
    expect(passedEnv).toEqual({
      SystemRoot: 'C:\\Windows',
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\NVIDIA Corporation\\NVSMI',
    })
    expect(passedEnv).not.toHaveProperty('OPENSUPERBOT_API_KEY')
  })

  it('falls back to Linux AMD ROCm when nvidia-smi fails', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async (file) => {
      if (file === 'nvidia-smi') throw new Error('ENOENT')
      if (file === 'rocm-smi') {
        return {
          stdout: JSON.stringify({
            card0: {
              'Card Series': 'AMD Radeon RX 7900 XTX',
              'VRAM Total Memory (B)': String(24 * GiB),
              'VRAM Total Used Memory (B)': '1048576',
            },
          }),
        }
      }
      throw new Error(`unexpected command ${file}`)
    })
    const hw = await probeHostHardware({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 32 * GiB,
      cpus: () => [{ model: 'AMD Ryzen 9 7900X' }],
      execFile,
    })
    expect(hw.memoryKind).toBe('discrete_gpu')
    expect(hw.effectiveVramGiB).toBe(24)
    expect(hw.gpus).toEqual([
      { name: 'AMD Radeon RX 7900 XTX', vendor: 'amd', vramGiB: 24, unified: false },
    ])
  })

  it('parses Linux AMD ROCm JSON even when rocm-smi emits leading WARNING banner lines', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async (file) => {
      if (file === 'nvidia-smi') throw new Error('ENOENT')
      if (file === 'rocm-smi') {
        return {
          stdout: [
            'WARNING: AMD GPU device(s) is/are in a low-power state.',
            'WARNING: Some metrics may be unavailable.',
            JSON.stringify({
              card0: {
                'Card Series': 'AMD Radeon RX 7900 XT',
                'VRAM Total Memory (B)': String(20 * GiB),
              },
            }),
          ].join('\n'),
        }
      }
      throw new Error(`unexpected command ${file}`)
    })
    const hw = await probeHostHardware({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 32 * GiB,
      cpus: () => [{ model: 'AMD Ryzen 9 7900X' }],
      execFile,
    })
    expect(hw.memoryKind).toBe('discrete_gpu')
    expect(hw.effectiveVramGiB).toBe(20)
    expect(hw.gpus).toEqual([
      { name: 'AMD Radeon RX 7900 XT', vendor: 'amd', vramGiB: 20, unified: false },
    ])
  })

  it('degrades to cpu_only when all GPU probes fail and sanitizes labels', async () => {
    const execFile = vi.fn<HardwareProbeExecFile>(async () => {
      throw new Error('timed out')
    })
    const longDirtyCpu = `\u0000Intel\t\nCore   ${'X'.repeat(200)}`
    const hw = await probeHostHardware({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 32 * GiB,
      cpus: () => [{ model: longDirtyCpu }],
      execFile,
    })
    expect(hw.memoryKind).toBe('cpu_only')
    expect(hw.effectiveVramGiB).toBeNull()
    expect(hw.gpus).toEqual([])
    expect(hw.cpuModel.length).toBeLessThanOrEqual(120)
    expect(hw.cpuModel).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(JSON.stringify(hw)).not.toContain(os.hostname())
  })
})

describe('recommendLocalModels', () => {
  it('recommends cloud_recommended for 8GB Apple Silicon and CPU-only machines', () => {
    const mac8 = recommendLocalModels(
      makeHardware({ totalRamGiB: 8, effectiveVramGiB: 6, memoryKind: 'unified' }),
      makeOllama(),
    )
    expect(mac8.tier).toBe('cloud_recommended')
    expect(mac8.preferCloud).toBe(true)
    expect(mac8.recommendedConcurrency).toBe(1)
    expect(mac8.primaryModelId).toBe('qwen3:4b')
    expect(mac8.models).toEqual([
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
    ])

    const cpuOnly = recommendLocalModels(
      makeHardware({
        platform: 'linux',
        arch: 'x64',
        totalRamGiB: 32,
        memoryKind: 'cpu_only',
        effectiveVramGiB: null,
        gpus: [],
      }),
      makeOllama(),
    )
    expect(cpuOnly.tier).toBe('cloud_recommended')
    expect(cpuOnly.preferCloud).toBe(true)
  })

  it('recommends entry tier for 8GB discrete GPU (6..10.9 GiB VRAM)', () => {
    const rec = recommendLocalModels(
      makeHardware({
        platform: 'linux',
        arch: 'x64',
        totalRamGiB: 16,
        memoryKind: 'discrete_gpu',
        effectiveVramGiB: 8,
        gpus: [{ name: 'RTX 4060', vendor: 'nvidia', vramGiB: 8, unified: false }],
      }),
      makeOllama(),
    )
    expect(rec.tier).toBe('entry')
    expect(rec.preferCloud).toBe(false)
    expect(rec.recommendedConcurrency).toBe(1)
    expect(rec.models.map((m) => m.id)).toEqual(['qwen3:8b', 'qwen3:4b'])
    expect(rec.models.map((m) => m.reasonCode)).toEqual(['entry_text_tools', 'fast_text_tools'])
  })

  it('recommends balanced tier for 16GB Mac / 12GB GPU and adds qwen3:14b at >= 15 GiB (24GB Mac)', () => {
    const mac16 = recommendLocalModels(
      makeHardware({ totalRamGiB: 16, effectiveVramGiB: 12 }),
      makeOllama(),
    )
    expect(mac16.tier).toBe('balanced')
    expect(mac16.recommendedConcurrency).toBe(1)
    expect(mac16.models.map((m) => m.id)).toEqual(['qwen3-vl:8b', 'qwen3:8b'])
    expect(mac16.models[0]?.vision).toBe(true)

    const mac24 = recommendLocalModels(
      makeHardware({ totalRamGiB: 24, effectiveVramGiB: 18 }),
      makeOllama(),
    )
    expect(mac24.tier).toBe('balanced')
    expect(mac24.recommendedConcurrency).toBe(1)
    expect(mac24.models.map((m) => m.id)).toEqual(['qwen3-vl:8b', 'qwen3:8b', 'qwen3:14b'])
    expect(mac24.models[2]).toMatchObject({ role: 'quality', vision: false, approxSizeGiB: 9.3, reasonCode: 'strong_text_tools' })
  })

  it('recommends high tier with concurrency 2 and splits ordering at 26 GiB (32GB vs 36GB Mac / 24GB GPU)', () => {
    const mac32 = recommendLocalModels(
      makeHardware({ totalRamGiB: 32, effectiveVramGiB: 24 }),
      makeOllama(),
    )
    expect(mac32.tier).toBe('high')
    expect(mac32.recommendedConcurrency).toBe(2)
    expect(mac32.models.map((m) => m.id)).toEqual(['qwen3:14b', 'qwen3-vl:8b', 'qwen3:30b-a3b'])
    expect(mac32.models.map((m) => m.role)).toEqual(['primary', 'vision', 'fast'])

    const mac36 = recommendLocalModels(
      makeHardware({ totalRamGiB: 36, effectiveVramGiB: 27 }),
      makeOllama(),
    )
    expect(mac36.tier).toBe('high')
    expect(mac36.recommendedConcurrency).toBe(2)
    expect(mac36.models.map((m) => m.id)).toEqual(['qwen3:30b-a3b', 'qwen3-vl:8b', 'qwen3:32b'])
    expect(mac36.models.map((m) => m.role)).toEqual(['primary', 'vision', 'quality'])
  })

  it('recommends workstation tier with concurrency 4 for 64GB Mac / 48GB GPU', () => {
    const mac64 = recommendLocalModels(
      makeHardware({ totalRamGiB: 64, effectiveVramGiB: 48 }),
      makeOllama(),
    )
    expect(mac64.tier).toBe('workstation')
    expect(mac64.preferCloud).toBe(false)
    expect(mac64.recommendedConcurrency).toBe(4)
    expect(mac64.models.map((m) => m.id)).toEqual(['qwen3:32b', 'qwen3:30b-a3b', 'qwen3-vl:8b'])
    expect(mac64.models.map((m) => m.reasonCode)).toEqual([
      'flagship_local_tools',
      'fast_moe_tools',
      'balanced_vision_tools',
    ])
  })

  it('matches installed models strictly without cross-matching sizes and picks first installed as primaryModelId', () => {
    const rec = recommendLocalModels(
      makeHardware({ totalRamGiB: 24, effectiveVramGiB: 18 }),
      makeOllama({
        installedModels: [
          { name: 'qwen3:4b', sizeBytes: 2_600_000_000, parameterSize: '4B', quantization: 'Q4_K_M', family: 'qwen3' },
          { name: 'Qwen3:14b', sizeBytes: 9_300_000_000, parameterSize: '14B', quantization: 'Q4_K_M', family: 'qwen3' },
        ],
      }),
    )
    expect(rec.models.find((m) => m.id === 'qwen3-vl:8b')).toMatchObject({ installed: false, installedName: null })
    expect(rec.models.find((m) => m.id === 'qwen3:8b')).toMatchObject({ installed: false, installedName: null })
    expect(rec.models.find((m) => m.id === 'qwen3:14b')).toMatchObject({ installed: true, installedName: 'Qwen3:14b' })
    expect(rec.primaryModelId).toBe('Qwen3:14b')
  })

  it('falls back safely to cloud_recommended for NaN / Infinity memory or VRAM and ignores installedModels when not running', () => {
    const weirdCases = [
      makeHardware({ totalRamGiB: Number.NaN, effectiveVramGiB: 48 }),
      makeHardware({ totalRamGiB: Number.POSITIVE_INFINITY, effectiveVramGiB: 48 }),
      makeHardware({ totalRamGiB: 64, effectiveVramGiB: Number.NaN }),
      makeHardware({ totalRamGiB: 64, effectiveVramGiB: Number.POSITIVE_INFINITY }),
      makeHardware({ totalRamGiB: 64, effectiveVramGiB: Number.NEGATIVE_INFINITY }),
    ]
    for (const hw of weirdCases) {
      const rec = recommendLocalModels(hw, makeOllama())
      expect(rec.tier).toBe('cloud_recommended')
      expect(rec.preferCloud).toBe(true)
      expect(rec.recommendedConcurrency).toBe(1)
      expect(rec.primaryModelId).toBe('qwen3:4b')
    }

    for (const status of ['unreachable', 'remote_skipped'] as const) {
      const rec = recommendLocalModels(
        makeHardware({ totalRamGiB: 24, effectiveVramGiB: 18 }),
        makeOllama({
          status,
          installedModels: [
            { name: 'qwen3:14b', sizeBytes: 9_300_000_000, parameterSize: '14B', quantization: 'Q4_K_M', family: 'qwen3' },
            { name: 'qwen3-vl:8b', sizeBytes: 6_100_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
          ],
        }),
      )
      expect(rec.models.every((m) => !m.installed && m.installedName === null)).toBe(true)
      expect(rec.primaryModelId).toBe('qwen3-vl:8b')
    }
  })

  it('matches official OCI library prefixes while prioritizing exact matches and rejecting third-party namespaces', () => {
    const ociRec = recommendLocalModels(
      makeHardware({ totalRamGiB: 24, effectiveVramGiB: 18 }),
      makeOllama({
        installedModels: [
          { name: 'registry.ollama.ai/library/qwen3-vl:8b', sizeBytes: 6_100_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
          { name: 'library/qwen3:8b', sizeBytes: 5_200_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3' },
          { name: 'myorg/qwen3:14b', sizeBytes: 9_300_000_000, parameterSize: '14B', quantization: 'Q4_K_M', family: 'qwen3' },
          { name: 'library/evil/qwen3:14b', sizeBytes: 9_300_000_000, parameterSize: '14B', quantization: 'Q4_K_M', family: 'qwen3' },
        ],
      }),
    )
    expect(ociRec.models.find((m) => m.id === 'qwen3-vl:8b')).toMatchObject({
      installed: true,
      installedName: 'registry.ollama.ai/library/qwen3-vl:8b',
    })
    expect(ociRec.models.find((m) => m.id === 'qwen3:8b')).toMatchObject({
      installed: true,
      installedName: 'library/qwen3:8b',
    })
    expect(ociRec.models.find((m) => m.id === 'qwen3:14b')).toMatchObject({
      installed: false,
      installedName: null,
    })
    expect(ociRec.primaryModelId).toBe('registry.ollama.ai/library/qwen3-vl:8b')

    // Third-party namespace alone never matches, and exact match wins over library/ prefix
    const thirdPartyOnly = recommendLocalModels(
      makeHardware({ totalRamGiB: 16, effectiveVramGiB: 12 }),
      makeOllama({
        installedModels: [
          { name: 'myorg/qwen3-vl:8b', sizeBytes: 6_100_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
          { name: 'library/qwen3:8b', sizeBytes: 5_200_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3' },
          { name: 'qwen3:8b', sizeBytes: 5_200_000_000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3' },
        ],
      }),
    )
    expect(thirdPartyOnly.models.find((m) => m.id === 'qwen3-vl:8b')).toMatchObject({
      installed: false,
      installedName: null,
    })
    expect(thirdPartyOnly.models.find((m) => m.id === 'qwen3:8b')).toMatchObject({
      installed: true,
      installedName: 'qwen3:8b',
    })
  })
})

describe('probeLocalOllama', () => {
  it('fetches /api/version and /api/tags with redirect manual, no auth headers, dedupes & sorts models, and warns on < 0.12.7', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith('/api/version')) {
        return jsonResponse({ version: '0.12.6', extraSecretField: 'do-not-expose' })
      }
      if (url.endsWith('/api/tags')) {
        return jsonResponse({
          models: [
            { name: 'qwen3:14b', size: 9300000000, details: { parameter_size: '14B', quantization_level: 'Q4_K_M', family: 'qwen3' } },
            { name: 'qwen3-vl:8b', size: 6100000000, details: { parameter_size: '8B', quantization_level: 'Q4_K_M', family: 'qwen3vl' } },
            { name: 'QWEN3:14B', size: 9300000000 }, // case-insensitive duplicate
            { name: '   ', size: 100 }, // blank skipped
            { name: 'bad\u0000model\n', size: -5 }, // sanitized name, negative size -> null
          ],
        })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const result = await probeLocalOllama('http://localhost:11434/v1', { fetchImpl })
    expect(calls).toHaveLength(2)
    expect(calls.map((c) => c.url).sort()).toEqual([
      'http://localhost:11434/api/tags',
      'http://localhost:11434/api/version',
    ])
    for (const c of calls) {
      expect(c.init?.redirect).toBe('manual')
      expect(c.init?.method).toBe('GET')
      const headers = new Headers(c.init?.headers)
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('cookie')).toBe(false)
    }

    expect(result.status).toBe('running')
    expect(result.origin).toBe('http://localhost:11434')
    expect(result.version).toBe('0.12.6')
    expect(result.versionWarning).toBe('upgrade_for_vision_tools')
    expect(result.installedModels).toEqual([
      { name: 'badmodel', sizeBytes: null, parameterSize: null, quantization: null, family: null },
      { name: 'qwen3-vl:8b', sizeBytes: 6100000000, parameterSize: '8B', quantization: 'Q4_K_M', family: 'qwen3vl' },
      { name: 'qwen3:14b', sizeBytes: 9300000000, parameterSize: '14B', quantization: 'Q4_K_M', family: 'qwen3' },
    ])
    expect(JSON.stringify(result)).not.toContain('do-not-expose')
  })

  it('refuses non-loopback targets directly (defense-in-depth) with zero fetch calls', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const result = await probeLocalOllama('http://169.254.169.254/latest', { fetchImpl })
    expect(result).toEqual({
      status: 'remote_skipped',
      origin: null,
      version: null,
      versionWarning: null,
      installedModels: [],
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('does not follow 3xx redirects and never leaks raw body text from non-Ollama services', async () => {
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/version')) {
        return new Response('SECRET_REDIRECT_TOKEN', {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
      }
      return new Response('<html>TOP_SECRET_INTERNAL_SERVICE</html>', { status: 200 })
    }) as unknown as typeof fetch

    const result = await probeLocalOllama('http://localhost:11434', { fetchImpl })
    expect(result.status).toBe('unreachable')
    expect(result.version).toBeNull()
    expect(result.installedModels).toEqual([])
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('SECRET_REDIRECT_TOKEN')
    expect(serialized).not.toContain('TOP_SECRET_INTERNAL_SERVICE')
  })

  it('aborts streaming responses that exceed 256 KiB and rejects oversized Content-Length', async () => {
    let chunksPulled = 0
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/version')) {
        return new Response(JSON.stringify({ version: '0.12.7' }), {
          status: 200,
          headers: { 'content-length': String(300 * 1024) },
        })
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1
          if (chunksPulled > 12) {
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(32 * 1024).fill(65))
        },
      })
      return new Response(stream, { status: 200 })
    }) as unknown as typeof fetch

    const result = await probeLocalOllama('http://localhost:11434', { fetchImpl })
    expect(result.status).toBe('unreachable')
    expect(result.version).toBeNull()
    expect(result.installedModels).toEqual([])
    // 256 KiB = 8 chunks of 32 KiB; chunk 9 pushes total to 288 KiB > 256 KiB and cancels stream
    expect(chunksPulled).toBeLessThanOrEqual(10)
  })

  it('caps installedModels at 100 entries and allows version-only running detection', async () => {
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/version')) return jsonResponse({ version: '0.13.0' })
      return jsonResponse({
        models: Array.from({ length: 120 }, (_, i) => ({
          name: `model-${String(i).padStart(3, '0')}:latest`,
          size: 1024,
        })),
      })
    }) as unknown as typeof fetch

    const full = await probeLocalOllama('http://localhost:11434', { fetchImpl })
    expect(full.status).toBe('running')
    expect(full.versionWarning).toBeNull()
    expect(full.installedModels).toHaveLength(100)

    const versionOnlyFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/version')) return jsonResponse({ version: '0.12.7' })
      return new Response('err', { status: 500 })
    }) as unknown as typeof fetch
    const partial = await probeLocalOllama('http://localhost:11434', { fetchImpl: versionOnlyFetch })
    expect(partial.status).toBe('running')
    expect(partial.version).toBe('0.12.7')
    expect(partial.installedModels).toEqual([])

    const tagsOnlyFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'qwen3:8b', size: 5_200_000_000 }] })
      return new Response('err', { status: 500 })
    }) as unknown as typeof fetch
    const tagsOnly = await probeLocalOllama('http://localhost:11434', { fetchImpl: tagsOnlyFetch })
    expect(tagsOnly.status).toBe('running')
    expect(tagsOnly.version).toBeNull()
    expect(tagsOnly.versionWarning).toBeNull()
    expect(tagsOnly.installedModels).toHaveLength(1)
  })

  it('rejects non-Ollama /api/version banners and invalid SemVer payloads with zero banner leakage', async () => {
    const bannerFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/version')) {
        return jsonResponse({ version: 'InternalAdmin 2.1 (prod-secret)' })
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const bannerResult = await probeLocalOllama('http://localhost:11434', { fetchImpl: bannerFetch })
    expect(bannerResult).toEqual({
      status: 'unreachable',
      origin: 'http://localhost:11434',
      version: null,
      versionWarning: null,
      installedModels: [],
    })
    expect(JSON.stringify(bannerResult)).not.toContain('InternalAdmin')
    expect(JSON.stringify(bannerResult)).not.toContain('prod-secret')

    const htmlSuffixFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/version')) {
        return jsonResponse({ version: '0.12.7-<script>alert(1)</script>' })
      }
      return new Response('err', { status: 500 })
    }) as unknown as typeof fetch

    const htmlResult = await probeLocalOllama('http://localhost:11434', { fetchImpl: htmlSuffixFetch })
    expect(htmlResult.status).toBe('unreachable')
    expect(htmlResult.version).toBeNull()
    expect(JSON.stringify(htmlResult)).not.toContain('<script>')
  })
})

describe('createHardwareAutopilot caching, refresh, and single-flight deduplication', () => {
  it('caches hardware (5 min) and Ollama (5 s), supports refresh=true, and deduplicates concurrent callers', async () => {
    let clock = 1_700_000_000_000
    let hwCalls = 0
    let ollamaTagCalls = 0
    let installedVersion = '0.12.7'

    let resolveFirstFetch: (() => void) | null = null
    const firstFetchGate = new Promise<void>((r) => {
      resolveFirstFetch = r
    })

    const execFile = vi.fn<HardwareProbeExecFile>(async () => {
      hwCalls += 1
      return { stdout: 'NVIDIA GeForce RTX 4090, 24564\n' }
    })

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (ollamaTagCalls === 0 && url.endsWith('/api/tags')) {
        ollamaTagCalls += 1
        await firstFetchGate
        return jsonResponse({ models: [{ name: 'qwen3:14b', size: 9_300_000_000 }] })
      }
      if (url.endsWith('/api/tags')) {
        ollamaTagCalls += 1
        return jsonResponse({ models: [{ name: 'qwen3:32b', size: 20_000_000_000 }] })
      }
      return jsonResponse({ version: installedVersion })
    }) as unknown as typeof fetch

    const autopilot = createHardwareAutopilot({
      platform: 'linux',
      arch: 'x64',
      totalmem: () => 32 * GiB,
      cpus: () => [{ model: 'AMD Ryzen 9 7950X' }],
      env: {},
      execFile,
      fetchImpl,
      now: () => clock,
    })

    // 3 concurrent requests share 1 hardware probe and 1 Ollama probe
    const p1 = autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    const p2 = autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    const p3 = autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    resolveFirstFetch!()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])

    expect(r1.ok && r2.ok && r3.ok).toBe(true)
    expect(hwCalls).toBe(1)
    expect(ollamaTagCalls).toBe(1)

    // Within 5s: both hardware and Ollama hit cache
    clock += 4_000
    const r4 = await autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    expect(r4.ok).toBe(true)
    expect(hwCalls).toBe(1)
    expect(ollamaTagCalls).toBe(1)

    // After 6s: Ollama TTL expired (5s), hardware still cached (5m)
    clock += 2_000
    const r5 = await autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    expect(r5.ok).toBe(true)
    expect(hwCalls).toBe(1)
    expect(ollamaTagCalls).toBe(2)

    // refresh: true bypasses both caches immediately
    installedVersion = '0.13.0'
    const r6 = await autopilot.detect({ refresh: true, localLlm: { currentConcurrency: 2, locked: true } })
    expect(r6.ok).toBe(true)
    if (r6.ok) {
      expect(r6.report.ollama.version).toBe('0.13.0')
      expect(r6.report.localLlm).toEqual({ currentConcurrency: 2, locked: true })
    }
    expect(hwCalls).toBe(2)
    expect(ollamaTagCalls).toBe(3)
  })

  it('skips remote URLs without calling fetch and rejects invalid baseURL', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const autopilot = createHardwareAutopilot({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 16 * GiB,
      cpus: () => [{ model: 'Apple M3' }],
      env: {},
      fetchImpl,
    })

    const bad = await autopilot.detect({
      baseURL: 'http://user:pass@localhost:11434/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(bad).toEqual({ ok: false, code: 'invalid_base_url' })

    const remote = await autopilot.detect({
      baseURL: 'http://192.168.1.50:11434/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(remote.ok).toBe(true)
    if (remote.ok) {
      expect(remote.report.ollama).toEqual({
        status: 'remote_skipped',
        origin: null,
        version: null,
        versionWarning: null,
        installedModels: [],
      })
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('caps Ollama origin cache at 16 entries and evicts oldest', async () => {
    let tagCalls = 0
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/tags')) {
        tagCalls += 1
        return jsonResponse({ models: [] })
      }
      return jsonResponse({ version: '0.12.7' })
    }) as unknown as typeof fetch

    const autopilot = createHardwareAutopilot({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 16 * GiB,
      cpus: () => [{ model: 'Apple M3' }],
      env: {},
      fetchImpl,
      now: () => 1_700_000_000_000,
    })

    // Probe 17 distinct loopback ports -> port 11400 is evicted
    for (let i = 0; i < 17; i += 1) {
      await autopilot.detect({
        baseURL: `http://127.0.0.1:${11400 + i}/v1`,
        localLlm: { currentConcurrency: 1, locked: false },
      })
    }
    expect(tagCalls).toBe(17)

    // Port 11416 is still cached
    await autopilot.detect({
      baseURL: 'http://127.0.0.1:11416/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(tagCalls).toBe(17)

    // Port 11400 was evicted so probing it again triggers a fetch
    await autopilot.detect({
      baseURL: 'http://127.0.0.1:11400/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(tagCalls).toBe(18)
  })

  it('prevents an older in-flight probe from overwriting a fresher refresh=true result and honors OLLAMA_HOST', async () => {
    let clock = 1_700_000_000_000
    let releaseSlowTags: (() => void) | null = null
    const slowTagsGate = new Promise<void>((r) => {
      releaseSlowTags = r
    })
    let callCount = 0

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      expect(url.startsWith('http://127.0.0.1:11435/')).toBe(true)
      if (url.endsWith('/api/version')) {
        return jsonResponse({ version: '0.12.7' })
      }
      callCount += 1
      if (callCount === 1) {
        await slowTagsGate
        return jsonResponse({ models: [{ name: 'stale-model:latest', size: 100 }] })
      }
      return jsonResponse({ models: [{ name: 'fresh-model:latest', size: 200 }] })
    }) as unknown as typeof fetch

    const autopilot = createHardwareAutopilot({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 16 * GiB,
      cpus: () => [{ model: 'Apple M3' }],
      env: { OLLAMA_HOST: '0.0.0.0:11435' },
      fetchImpl,
      now: () => clock,
    })

    // Start slow initial probe
    const pSlow = autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    // Start refresh=true probe that completes first
    const rFresh = await autopilot.detect({ refresh: true, localLlm: { currentConcurrency: 1, locked: false } })
    expect(rFresh.ok).toBe(true)
    if (rFresh.ok) {
      expect(rFresh.report.ollama.origin).toBe('http://127.0.0.1:11435')
      expect(rFresh.report.ollama.installedModels.map((m) => m.name)).toEqual(['fresh-model:latest'])
    }

    // Now let the stale slow probe finish
    releaseSlowTags!()
    await pSlow

    // Subsequent cached read MUST still return fresh-model:latest, not stale-model:latest
    const rCached = await autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    expect(rCached.ok).toBe(true)
    if (rCached.ok) {
      expect(rCached.report.ollama.installedModels.map((m) => m.name)).toEqual(['fresh-model:latest'])
    }

    // Advance clock past 5 min hardware TTL to ensure hardware cache expires cleanly
    clock += 5 * 60_000 + 1
    const rExpired = await autopilot.detect({ localLlm: { currentConcurrency: 1, locked: false } })
    expect(rExpired.ok).toBe(true)
  })

  it('prevents stale pre-refresh probe from colliding on generation number after cache eviction', async () => {
    let releaseSlowA: (() => void) | null = null
    const slowAGate = new Promise<void>((r) => {
      releaseSlowA = r
    })
    let origin0TagCalls = 0

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/version')) {
        return jsonResponse({ version: '0.12.7' })
      }
      if (url.startsWith('http://127.0.0.1:11400/')) {
        origin0TagCalls += 1
        if (origin0TagCalls === 1) {
          await slowAGate
          return jsonResponse({ models: [{ name: 'stale-probe-a:latest', size: 100 }] })
        }
        if (origin0TagCalls === 2) {
          return jsonResponse({ models: [{ name: 'fresh-probe-b:latest', size: 200 }] })
        }
        return jsonResponse({ models: [{ name: 'fresher-probe-c:latest', size: 300 }] })
      }
      return jsonResponse({ models: [] })
    }) as unknown as typeof fetch

    const autopilot = createHardwareAutopilot({
      platform: 'darwin',
      arch: 'arm64',
      totalmem: () => 16 * GiB,
      cpus: () => [{ model: 'Apple M3' }],
      env: {},
      fetchImpl,
      now: () => 1_700_000_000_000,
    })

    // 1. Start slow probe A on origin0
    const pSlowA = autopilot.detect({
      baseURL: 'http://127.0.0.1:11400/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })

    // 2. Run fast refresh=true probe B on origin0 (completes & clears ollamaInFlight for origin0)
    const rB = await autopilot.detect({
      baseURL: 'http://127.0.0.1:11400/v1',
      refresh: true,
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(rB.ok).toBe(true)
    if (rB.ok) {
      expect(rB.report.ollama.installedModels.map((m) => m.name)).toEqual(['fresh-probe-b:latest'])
    }

    // 3. Probe 16 other origins to evict origin0 from cache (and delete origin0 from ollamaGen)
    for (let i = 1; i <= 16; i += 1) {
      await autopilot.detect({
        baseURL: `http://127.0.0.1:${11400 + i}/v1`,
        localLlm: { currentConcurrency: 1, locked: false },
      })
    }

    // 4. Probe origin0 again (probe C) -> must get a strictly higher monotonic seq than probe A
    const rC = await autopilot.detect({
      baseURL: 'http://127.0.0.1:11400/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(rC.ok).toBe(true)
    if (rC.ok) {
      expect(rC.report.ollama.installedModels.map((m) => m.name)).toEqual(['fresher-probe-c:latest'])
    }

    // 5. Release slow probe A; it must NOT overwrite fresher-probe-c in cache
    releaseSlowA!()
    await pSlowA

    const rCached = await autopilot.detect({
      baseURL: 'http://127.0.0.1:11400/v1',
      localLlm: { currentConcurrency: 1, locked: false },
    })
    expect(rCached.ok).toBe(true)
    if (rCached.ok) {
      expect(rCached.report.ollama.installedModels.map((m) => m.name)).toEqual(['fresher-probe-c:latest'])
    }
    expect(origin0TagCalls).toBe(3)
  })
})
