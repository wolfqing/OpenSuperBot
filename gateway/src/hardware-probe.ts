import { execFile as nodeExecFile } from 'node:child_process'
import os from 'node:os'

export type HardwareMemoryKind = 'unified' | 'discrete_gpu' | 'cpu_only'

export type HardwareGpuVendor = 'apple' | 'nvidia' | 'amd' | 'unknown'

export type HardwareTier =
  | 'cloud_recommended'
  | 'entry'
  | 'balanced'
  | 'high'
  | 'workstation'

export type HardwareSummary = {
  platform: NodeJS.Platform
  arch: string
  cpuModel: string
  cpuCores: number
  /** 系统总内存（GiB，保留 1 位小数） */
  totalRamGiB: number
  memoryKind: HardwareMemoryKind
  /** 可用于本地模型推理的有效显存/统一内存预算（GiB，保留 1 位小数；cpu_only 时为 null） */
  effectiveVramGiB: number | null
  gpus: Array<{
    name: string
    vendor: HardwareGpuVendor
    /** 独显显存（GiB，保留 1 位小数）；统一内存芯片时与 totalRamGiB 区分，标 null 并在 unified 字段体现 */
    vramGiB: number | null
    unified: boolean
  }>
}

export type OllamaInstalledModel = {
  name: string
  sizeBytes: number | null
  parameterSize: string | null
  quantization: string | null
  family: string | null
}

export type OllamaProbeStatus =
  | 'running'
  | 'unreachable'
  | 'remote_skipped'

export type OllamaProbeResult = {
  status: OllamaProbeStatus
  /** 实际探测的回环 origin（如 http://localhost:11434）；remote_skipped 时为 null */
  origin: string | null
  version: string | null
  /** 版本低于 0.12.7 时提示升级以获得 qwen3-vl 工具调用 + 视觉支持 */
  versionWarning: 'upgrade_for_vision_tools' | null
  installedModels: OllamaInstalledModel[]
}

export type RecommendedModelRole = 'primary' | 'vision' | 'fast' | 'quality'

export type RecommendedModelReasonCode =
  | 'balanced_vision_tools'
  | 'lightweight_fallback'
  | 'entry_text_tools'
  | 'fast_text_tools'
  | 'strong_text_tools'
  | 'fast_moe_tools'
  | 'flagship_local_tools'

export type RecommendedLocalModel = {
  id: string
  role: RecommendedModelRole
  vision: boolean
  approxSizeGiB: number
  installed: boolean
  /** 命中本机已装模型时的真实标签名（如 qwen3-vl:8b），未装为 null */
  installedName: string | null
  pullCommand: string
  reasonCode: RecommendedModelReasonCode
}

export type HardwareRecommendation = {
  tier: HardwareTier
  preferCloud: boolean
  recommendedConcurrency: number
  /** 首选推荐模型（优先挑选本机已安装的匹配项，否则取档位主推模型） */
  primaryModelId: string
  models: RecommendedLocalModel[]
}

export type HardwareAutopilotReport = {
  detectedAt: string
  hardware: HardwareSummary
  ollama: OllamaProbeResult
  recommendation: HardwareRecommendation
  localLlm: {
    currentConcurrency: number
    locked: boolean
  }
}

export type HardwareProbeExecOptions = {
  timeout?: number
  maxBuffer?: number
  env?: Record<string, string | undefined>
  windowsHide?: boolean
}

export type HardwareProbeExecFile = (
  file: string,
  args: readonly string[],
  options: HardwareProbeExecOptions,
) => Promise<{ stdout: string; stderr?: string }>

export type HostHardwareDeps = {
  platform?: NodeJS.Platform
  arch?: string
  totalmem?: () => number
  cpus?: () => Array<{ model?: string }>
  execFile?: HardwareProbeExecFile
  env?: Record<string, string | undefined>
}

export type OllamaProbeDeps = {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export type HardwareAutopilotDeps = HostHardwareDeps & OllamaProbeDeps & {
  now?: () => number
  hardwareCacheTtlMs?: number
  ollamaCacheTtlMs?: number
}

export type HardwareAutopilotDetectOptions = {
  baseURL?: string
  refresh?: boolean
  localLlm: {
    currentConcurrency: number
    locked: boolean
  }
}

export type HardwareAutopilotDetectResult =
  | { ok: true; report: HardwareAutopilotReport }
  | { ok: false; code: 'invalid_base_url' }

export type HardwareAutopilot = {
  detect(opts: HardwareAutopilotDetectOptions): Promise<HardwareAutopilotDetectResult>
}

export type LoopbackOriginResolution =
  | { kind: 'loopback'; origin: string }
  | { kind: 'remote_skipped' }
  | { kind: 'invalid' }

const MIN_OLLAMA_VISION_TOOLS_VERSION = [0, 12, 7] as const
const DEFAULT_OLLAMA_ORIGIN = 'http://localhost:11434'
const DEFAULT_OLLAMA_PORT = '11434'
const MAX_BASE_URL_LENGTH = 2048
const MAX_OLLAMA_HOST_LENGTH = 512
const DEFAULT_EXEC_TIMEOUT_MS = 2000
const DEFAULT_EXEC_MAX_BUFFER = 64 * 1024
const DEFAULT_OLLAMA_TIMEOUT_MS = 1500
const MAX_OLLAMA_BODY_BYTES = 256 * 1024
const MAX_GPUS = 16
const MAX_INSTALLED_MODELS = 100
const DEFAULT_HARDWARE_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_OLLAMA_CACHE_TTL_MS = 5_000
const MAX_OLLAMA_CACHE_ORIGINS = 16
const MAX_OLLAMA_VERSION_LENGTH = 48

const CONTROL_CHARS_C0 = /[\u0000-\u001f\u007f]/
const CONTROL_CHARS_ANY = /[\u0000-\u001f\u007f-\u009f]/
const CONTROL_CHARS_ALL = /[\u0000-\u001f\u007f-\u009f]/g

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function round1(value: number): number {
  const rounded = Math.round(value * 10) / 10
  return rounded === 0 ? 0 : rounded
}

function sanitizeLabel(raw: unknown, maxLen = 120): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(CONTROL_CHARS_ALL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim()
}

function sanitizeCompact(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(CONTROL_CHARS_ALL, '')
    .trim()
    .slice(0, maxLen)
    .trim()
}

function sanitizeOptionalMeta(raw: unknown, maxLen = 64): string | null {
  const cleaned = sanitizeLabel(raw, maxLen)
  return cleaned || null
}

/**
 * 解析 Ollama 版本号（如 "0.12.7"、"v0.13.0-rc1"、"0.12"）为 [major, minor, patch]。
 */
export function parseOllamaVersion(raw: unknown): [number, number, number] | null {
  if (typeof raw !== 'string') return null
  if (raw.length > MAX_OLLAMA_VERSION_LENGTH || CONTROL_CHARS_ANY.test(raw)) return null
  const trimmed = raw.trim()
  const match = /^v?(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?(?:[-+][0-9A-Za-z._+-]{1,32})?$/i.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] !== undefined ? Number(match[3]) : 0
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return [major, minor, patch]
}

/**
 * 判断 Ollama 版本号是否严格低于指定最低版本（例如 [0, 12, 7]）。
 * 无法解析版本时返回 false（不误报）。
 */
export function isOllamaVersionBelow(
  version: string | null,
  min: readonly [number, number, number],
): boolean {
  if (!version) return false
  const parsed = parseOllamaVersion(version)
  if (!parsed) return false
  if (parsed[0] !== min[0]) return parsed[0] < min[0]
  if (parsed[1] !== min[1]) return parsed[1] < min[1]
  return parsed[2] < min[2]
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return null
  return [a, b, c, d]
}

function parseIpv6Hextets(addr: string): number[] | null {
  if (!addr || addr.includes('%')) return null
  let input = addr

  // 兼容未 hex 化的 IPv4 尾段（如 ::ffff:127.0.0.1）
  const lastColon = input.lastIndexOf(':')
  if (lastColon !== -1 && input.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4(input.slice(lastColon + 1))
    if (!ipv4) return null
    const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16)
    const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16)
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const parts = input.split('::')
  if (parts.length > 2) return null

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return []
    const groups = segment.split(':')
    const out: number[] = []
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }

  const left = parseGroups(parts[0]!)
  if (!left) return null
  if (parts.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseGroups(parts[1]!)
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function classifyLoopbackHostname(rawHostname: string): { kind: 'loopback'; safeHost: string } | { kind: 'remote_skipped' } {
  const host = rawHostname.toLowerCase().replace(/\.$/, '')
  if (!host) return { kind: 'remote_skipped' }

  if (
    host === 'localhost'
    || host === 'host.docker.internal'
    || host === 'host.containers.internal'
  ) {
    return { kind: 'loopback', safeHost: host }
  }

  // IPv6 字面量 [...]
  if (host.startsWith('[') && host.endsWith(']')) {
    const bare = host.slice(1, -1)
    const h = parseIpv6Hextets(bare)
    if (!h) return { kind: 'remote_skipped' }

    const zeroPrefix =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0
    if (zeroPrefix && h[7] === 1) {
      return { kind: 'loopback', safeHost: '[::1]' }
    }
    if (zeroPrefix && h[7] === 0) {
      return { kind: 'loopback', safeHost: '127.0.0.1' }
    }

    // IPv4-mapped IPv6 ::ffff:0:0/96（同时覆盖 Node URL 规范后的 ::ffff:7f00:1 与点分形式）
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      const a = (h[6]! >> 8) & 0xff
      const b = h[6]! & 0xff
      const c = (h[7]! >> 8) & 0xff
      const d = h[7]! & 0xff
      if (a === 127 || (a === 0 && b === 0 && c === 0 && d === 0)) {
        return { kind: 'loopback', safeHost: '127.0.0.1' }
      }
      return { kind: 'remote_skipped' }
    }

    return { kind: 'remote_skipped' }
  }

  // IPv4 字面量
  const ipv4 = parseIpv4(host)
  if (ipv4) {
    const [a, b, c, d] = ipv4
    if (a === 127) {
      return { kind: 'loopback', safeHost: `${a}.${b}.${c}.${d}` }
    }
    if (a === 0 && b === 0 && c === 0 && d === 0) {
      return { kind: 'loopback', safeHost: '127.0.0.1' }
    }
    return { kind: 'remote_skipped' }
  }

  return { kind: 'remote_skipped' }
}

function extractRawAuthority(rawUrl: string): string | null {
  const idx = rawUrl.indexOf('://')
  if (idx === -1) return null
  const rest = rawUrl.slice(idx + 3)
  const end = rest.search(/[/?#]/)
  return end === -1 ? rest : rest.slice(0, end)
}

function authorityHasExplicitPort(authority: string): boolean {
  if (authority.startsWith('[')) {
    return /\]:\d+$/.test(authority)
  }
  return /:\d+$/.test(authority)
}

function parseLoopbackCandidate(
  candidate: string,
  opts?: { defaultPortIfOmitted?: string },
): LoopbackOriginResolution {
  if (!/^https?:\/\//i.test(candidate)) return { kind: 'invalid' }

  const rawAuthority = extractRawAuthority(candidate)
  if (!rawAuthority || rawAuthority.includes('@') || rawAuthority.includes('\\')) {
    return { kind: 'invalid' }
  }

  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return { kind: 'invalid' }
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'invalid' }
  }
  if (url.username || url.password) {
    return { kind: 'invalid' }
  }
  if (url.port === '0') {
    return { kind: 'invalid' }
  }

  const classified = classifyLoopbackHostname(url.hostname)
  if (classified.kind !== 'loopback') {
    return { kind: 'remote_skipped' }
  }

  const hasExplicitPort = authorityHasExplicitPort(rawAuthority)
  const port = url.port || (!hasExplicitPort && opts?.defaultPortIfOmitted ? opts.defaultPortIfOmitted : '')
  const origin = `${url.protocol}//${classified.safeHost}${port ? `:${port}` : ''}`
  return { kind: 'loopback', origin }
}

/**
 * 解析并校验本机 Ollama 回环探活目标，防止 GET 端点 SSRF。
 */
export function resolveLoopbackOllamaOrigin(opts: {
  baseURL?: string
  ollamaHost?: string
}): LoopbackOriginResolution {
  if (opts.baseURL !== undefined) {
    if (CONTROL_CHARS_C0.test(opts.baseURL) || opts.baseURL.length > MAX_BASE_URL_LENGTH) {
      return { kind: 'invalid' }
    }
    const trimmed = opts.baseURL.trim()
    if (trimmed.length > 0) {
      return parseLoopbackCandidate(trimmed)
    }
  }

  if (opts.ollamaHost !== undefined) {
    if (!CONTROL_CHARS_C0.test(opts.ollamaHost) && opts.ollamaHost.length <= MAX_OLLAMA_HOST_LENGTH) {
      const trimmedHost = opts.ollamaHost.trim()
      if (trimmedHost.length > 0) {
        let candidate: string
        if (/^:\d{1,5}$/.test(trimmedHost)) {
          candidate = `http://127.0.0.1${trimmedHost}`
        } else if (trimmedHost.includes('://')) {
          candidate = trimmedHost
        } else if (
          !trimmedHost.startsWith('[')
          && trimmedHost.includes(':')
          && trimmedHost.indexOf(':') !== trimmedHost.lastIndexOf(':')
        ) {
          // 裸 IPv6 地址（例如 "::1" 或 "::"）
          candidate = `http://[${trimmedHost}]`
        } else {
          candidate = `http://${trimmedHost}`
        }

        const resolved = parseLoopbackCandidate(candidate, {
          defaultPortIfOmitted: DEFAULT_OLLAMA_PORT,
        })
        if (resolved.kind === 'loopback') {
          return resolved
        }
      }
    }
  }

  return { kind: 'loopback', origin: DEFAULT_OLLAMA_ORIGIN }
}

const defaultExecFile: HardwareProbeExecFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      args as string[],
      {
        shell: false,
        timeout: options.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? DEFAULT_EXEC_MAX_BUFFER,
        windowsHide: options.windowsHide ?? true,
        ...(options.env ? { env: options.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err)
          return
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout),
          stderr: typeof stderr === 'string' ? stderr : String(stderr),
        })
      },
    )
  })

function buildWindowsSafeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT
  const pathVal = env.PATH ?? env.Path
  if (systemRoot) out.SystemRoot = systemRoot
  if (pathVal) out.PATH = pathVal
  return out
}

function isGenericAppleCpuModel(model: string): boolean {
  if (!model) return true
  const lower = model.toLowerCase()
  return (
    lower === 'apple'
    || lower === 'unknown'
    || lower === 'virtualapple'
    || lower === 'apple processor'
  )
}

function parseNvidiaSmiOutput(stdout: string): HardwareSummary['gpus'] {
  const gpus: HardwareSummary['gpus'] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (gpus.length >= MAX_GPUS) break
    const trimmed = line.trim()
    if (!trimmed) continue
    const lastComma = trimmed.lastIndexOf(',')
    if (lastComma === -1) continue
    const rawName = trimmed.slice(0, lastComma)
    const rawMem = trimmed.slice(lastComma + 1).trim()
    const mib = Number(rawMem)
    if (!Number.isFinite(mib) || mib <= 0) continue
    const vramGiB = round1(mib / 1024)
    if (vramGiB <= 0) continue
    gpus.push({
      name: sanitizeLabel(rawName) || 'NVIDIA GPU',
      vendor: 'nvidia',
      vramGiB,
      unified: false,
    })
  }
  return gpus
}

function parseRocmSmiJsonOutput(stdout: string): HardwareSummary['gpus'] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    const firstBrace = stdout.indexOf('{')
    const lastBrace = stdout.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return []
    }
    try {
      parsed = JSON.parse(stdout.slice(firstBrace, lastBrace + 1))
    } catch {
      return []
    }
  }
  if (!isRecord(parsed)) return []

  const gpus: HardwareSummary['gpus'] = []
  for (const [cardKey, cardVal] of Object.entries(parsed)) {
    if (gpus.length >= MAX_GPUS) break
    if (!isRecord(cardVal)) continue

    let totalBytes: number | null = null
    let rawName: string | null = null
    for (const [k, v] of Object.entries(cardVal)) {
      const lk = k.trim().toLowerCase()
      if (lk === 'vram total memory (b)') {
        const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : Number.NaN
        if (Number.isFinite(n) && n > 0) {
          totalBytes = n
        }
      } else if ((lk === 'card series' || lk === 'card model') && typeof v === 'string' && !rawName) {
        rawName = v
      }
    }

    if (totalBytes === null) continue
    const vramGiB = round1(totalBytes / 1024 ** 3)
    if (vramGiB <= 0) continue
    const fallbackLabel = sanitizeLabel(cardKey, 40)
    const name = sanitizeLabel(rawName) || (fallbackLabel ? `AMD GPU (${fallbackLabel})` : 'AMD GPU')
    gpus.push({
      name,
      vendor: 'amd',
      vramGiB,
      unified: false,
    })
  }
  return gpus
}

/**
 * 只读、跨平台探测宿主机硬件摘要（内存、CPU 与统一内存/独显显存）。
 * 绝不返回主机名、用户名、序列号、路径或环境变量等敏感标识。
 */
export async function probeHostHardware(deps: HostHardwareDeps = {}): Promise<HardwareSummary> {
  const platform = deps.platform ?? os.platform()
  const arch = deps.arch ?? os.arch()
  const execFile = deps.execFile ?? defaultExecFile
  const env = deps.env ?? process.env

  let totalBytes = 0
  try {
    const rawBytes = (deps.totalmem ?? os.totalmem)()
    if (typeof rawBytes === 'number' && Number.isFinite(rawBytes) && rawBytes > 0) {
      totalBytes = rawBytes
    }
  } catch {
    totalBytes = 0
  }
  const totalRamGiB = round1(totalBytes / 1024 ** 3)

  let cpuList: Array<{ model?: string }> = []
  try {
    const rawCpus = (deps.cpus ?? os.cpus)()
    if (Array.isArray(rawCpus)) cpuList = rawCpus
  } catch {
    cpuList = []
  }
  const cpuCores = Math.max(1, cpuList.length)
  let cpuModel = sanitizeLabel(cpuList[0]?.model)

  // macOS Apple Silicon：统一内存
  if (platform === 'darwin' && arch === 'arm64') {
    if (isGenericAppleCpuModel(cpuModel)) {
      try {
        const { stdout } = await execFile(
          '/usr/sbin/sysctl',
          ['-n', 'machdep.cpu.brand_string'],
          {
            timeout: DEFAULT_EXEC_TIMEOUT_MS,
            maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
            windowsHide: true,
            env: { PATH: '/usr/sbin:/usr/bin:/bin' },
          },
        )
        const brand = sanitizeLabel(stdout)
        if (brand) cpuModel = brand
      } catch {
        // 静默降级
      }
    }
    const chipName = cpuModel || 'Apple Silicon'
    return {
      platform,
      arch,
      cpuModel,
      cpuCores,
      totalRamGiB,
      memoryKind: 'unified',
      effectiveVramGiB: round1(totalRamGiB * 0.75),
      gpus: [
        {
          name: chipName,
          vendor: 'apple',
          vramGiB: null,
          unified: true,
        },
      ],
    }
  }

  // macOS Intel：保守降级为 cpu_only
  if (platform === 'darwin') {
    return {
      platform,
      arch,
      cpuModel,
      cpuCores,
      totalRamGiB,
      memoryKind: 'cpu_only',
      effectiveVramGiB: null,
      gpus: [],
    }
  }

  // Linux / Windows：优先 NVIDIA，Linux 回退 AMD ROCm
  if (platform === 'linux' || platform === 'win32') {
    try {
      const { stdout } = await execFile(
        'nvidia-smi',
        ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
        {
          timeout: DEFAULT_EXEC_TIMEOUT_MS,
          maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
          windowsHide: true,
          env: platform === 'win32'
            ? buildWindowsSafeEnv(env)
            : { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/lib/wsl/lib' },
        },
      )
      const nvidiaGpus = parseNvidiaSmiOutput(stdout)
      if (nvidiaGpus.length > 0) {
        const effectiveVramGiB = round1(
          nvidiaGpus.reduce((sum, gpu) => sum + (gpu.vramGiB ?? 0), 0),
        )
        return {
          platform,
          arch,
          cpuModel,
          cpuCores,
          totalRamGiB,
          memoryKind: 'discrete_gpu',
          effectiveVramGiB,
          gpus: nvidiaGpus,
        }
      }
    } catch {
      // 无 NVIDIA 驱动或超时，继续回退
    }

    if (platform === 'linux') {
      try {
        const { stdout } = await execFile(
          'rocm-smi',
          ['--showmeminfo', 'vram', '--json'],
          {
            timeout: DEFAULT_EXEC_TIMEOUT_MS,
            maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
            windowsHide: true,
            env: { PATH: '/opt/rocm/bin:/usr/local/bin:/usr/bin:/bin' },
          },
        )
        const amdGpus = parseRocmSmiJsonOutput(stdout)
        if (amdGpus.length > 0) {
          const effectiveVramGiB = round1(
            amdGpus.reduce((sum, gpu) => sum + (gpu.vramGiB ?? 0), 0),
          )
          return {
            platform,
            arch,
            cpuModel,
            cpuCores,
            totalRamGiB,
            memoryKind: 'discrete_gpu',
            effectiveVramGiB,
            gpus: amdGpus,
          }
        }
      } catch {
        // 无 ROCm，静默降级
      }
    }
  }

  return {
    platform,
    arch,
    cpuModel,
    cpuCores,
    totalRamGiB,
    memoryKind: 'cpu_only',
    effectiveVramGiB: null,
    gpus: [],
  }
}

async function fetchBoundedJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<unknown | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    })

    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      return null
    }

    const contentLengthHeader = res.headers?.get?.('content-length')
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => {})
        return null
      }
    }

    let text: string
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let totalBytes = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {})
              return null
            }
            chunks.push(value)
          }
        }
      } finally {
        reader.releaseLock()
      }
      const merged = new Uint8Array(totalBytes)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      text = new TextDecoder().decode(merged)
    } else if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer()
      if (buf.byteLength > maxBytes) return null
      text = new TextDecoder().decode(buf)
    } else if (typeof res.text === 'function') {
      text = await res.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) return null
    } else {
      return null
    }

    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/**
 * 探测本机回环 Ollama 的运行状态、版本号与已装模型列表。
 * 强制二次回环校验、禁止重定向、限制响应体 256 KiB、绝不透传原始响应文本。
 */
export async function probeLocalOllama(
  origin: string,
  deps: OllamaProbeDeps = {},
): Promise<OllamaProbeResult> {
  const verified = resolveLoopbackOllamaOrigin({ baseURL: origin })
  if (verified.kind !== 'loopback') {
    return {
      status: 'remote_skipped',
      origin: null,
      version: null,
      versionWarning: null,
      installedModels: [],
    }
  }

  const safeOrigin = verified.origin
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS

  const [versionJson, tagsJson] = await Promise.all([
    fetchBoundedJson(`${safeOrigin}/api/version`, fetchImpl, timeoutMs, MAX_OLLAMA_BODY_BYTES),
    fetchBoundedJson(`${safeOrigin}/api/tags`, fetchImpl, timeoutMs, MAX_OLLAMA_BODY_BYTES),
  ])

  let version: string | null = null
  if (isRecord(versionJson) && typeof versionJson.version === 'string') {
    const rawVersion = versionJson.version
    if (parseOllamaVersion(rawVersion) !== null) {
      version = rawVersion.trim()
    }
  }
  const versionOk = version !== null
  const versionWarning: 'upgrade_for_vision_tools' | null =
    isOllamaVersionBelow(version, MIN_OLLAMA_VISION_TOOLS_VERSION)
      ? 'upgrade_for_vision_tools'
      : null

  let tagsOk = false
  const installedModels: OllamaInstalledModel[] = []
  if (isRecord(tagsJson) && Array.isArray(tagsJson.models)) {
    tagsOk = true
    const seenLower = new Set<string>()
    for (const item of tagsJson.models) {
      if (installedModels.length >= MAX_INSTALLED_MODELS) break
      if (!isRecord(item) || typeof item.name !== 'string') continue
      const name = sanitizeCompact(item.name, 200)
      if (!name) continue
      const lower = name.toLowerCase()
      if (seenLower.has(lower)) continue
      seenLower.add(lower)

      const sizeBytes =
        typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0
          ? item.size
          : null
      const details = isRecord(item.details) ? item.details : null

      installedModels.push({
        name,
        sizeBytes,
        parameterSize: sanitizeOptionalMeta(details?.parameter_size, 64),
        quantization: sanitizeOptionalMeta(details?.quantization_level, 64),
        family: sanitizeOptionalMeta(details?.family, 64),
      })
    }
    installedModels.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  const status: OllamaProbeStatus = tagsOk || versionOk ? 'running' : 'unreachable'
  return {
    status,
    origin: safeOrigin,
    version,
    versionWarning,
    installedModels,
  }
}

type RecommendedModelSpec = {
  id: string
  role: RecommendedModelRole
  vision: boolean
  approxSizeGiB: number
  reasonCode: RecommendedModelReasonCode
}

function stripOfficialOllamaLibraryPrefix(lowerName: string): string | null {
  if (lowerName.startsWith('registry.ollama.ai/library/')) {
    const rest = lowerName.slice('registry.ollama.ai/library/'.length)
    return rest && !rest.includes('/') ? rest : null
  }
  if (lowerName.startsWith('library/')) {
    const rest = lowerName.slice('library/'.length)
    return rest && !rest.includes('/') ? rest : null
  }
  return null
}

/**
 * 纯函数五档本地模型与并发推荐引擎。
 */
export function recommendLocalModels(
  hardware: HardwareSummary,
  ollama: OllamaProbeResult,
): HardwareRecommendation {
  let tier: HardwareTier
  let preferCloud = false
  let recommendedConcurrency = 1
  let specs: RecommendedModelSpec[]

  const vram = hardware.effectiveVramGiB
  if (
    !Number.isFinite(hardware.totalRamGiB)
    || hardware.totalRamGiB < 9.5
    || hardware.memoryKind === 'cpu_only'
    || vram === null
    || !Number.isFinite(vram)
    || vram < 6
  ) {
    tier = 'cloud_recommended'
    preferCloud = true
    recommendedConcurrency = 1
    specs = [
      {
        id: 'qwen3:4b',
        role: 'primary',
        vision: false,
        approxSizeGiB: 2.6,
        reasonCode: 'lightweight_fallback',
      },
    ]
  } else if (vram < 11) {
    tier = 'entry'
    recommendedConcurrency = 1
    specs = [
      {
        id: 'qwen3:8b',
        role: 'primary',
        vision: false,
        approxSizeGiB: 5.2,
        reasonCode: 'entry_text_tools',
      },
      {
        id: 'qwen3:4b',
        role: 'fast',
        vision: false,
        approxSizeGiB: 2.6,
        reasonCode: 'fast_text_tools',
      },
    ]
  } else if (vram < 20) {
    tier = 'balanced'
    recommendedConcurrency = 1
    specs = [
      {
        id: 'qwen3-vl:8b',
        role: 'primary',
        vision: true,
        approxSizeGiB: 6.1,
        reasonCode: 'balanced_vision_tools',
      },
      {
        id: 'qwen3:8b',
        role: 'fast',
        vision: false,
        approxSizeGiB: 5.2,
        reasonCode: 'fast_text_tools',
      },
    ]
    if (vram >= 15) {
      specs.push({
        id: 'qwen3:14b',
        role: 'quality',
        vision: false,
        approxSizeGiB: 9.3,
        reasonCode: 'strong_text_tools',
      })
    }
  } else if (vram < 44) {
    tier = 'high'
    recommendedConcurrency = 2
    if (vram >= 26) {
      specs = [
        {
          id: 'qwen3:30b-a3b',
          role: 'primary',
          vision: false,
          approxSizeGiB: 19,
          reasonCode: 'fast_moe_tools',
        },
        {
          id: 'qwen3-vl:8b',
          role: 'vision',
          vision: true,
          approxSizeGiB: 6.1,
          reasonCode: 'balanced_vision_tools',
        },
        {
          id: 'qwen3:32b',
          role: 'quality',
          vision: false,
          approxSizeGiB: 20,
          reasonCode: 'flagship_local_tools',
        },
      ]
    } else {
      specs = [
        {
          id: 'qwen3:14b',
          role: 'primary',
          vision: false,
          approxSizeGiB: 9.3,
          reasonCode: 'strong_text_tools',
        },
        {
          id: 'qwen3-vl:8b',
          role: 'vision',
          vision: true,
          approxSizeGiB: 6.1,
          reasonCode: 'balanced_vision_tools',
        },
        {
          id: 'qwen3:30b-a3b',
          role: 'fast',
          vision: false,
          approxSizeGiB: 19,
          reasonCode: 'fast_moe_tools',
        },
      ]
    }
  } else {
    tier = 'workstation'
    recommendedConcurrency = 4
    specs = [
      {
        id: 'qwen3:32b',
        role: 'primary',
        vision: false,
        approxSizeGiB: 20,
        reasonCode: 'flagship_local_tools',
      },
      {
        id: 'qwen3:30b-a3b',
        role: 'fast',
        vision: false,
        approxSizeGiB: 19,
        reasonCode: 'fast_moe_tools',
      },
      {
        id: 'qwen3-vl:8b',
        role: 'vision',
        vision: true,
        approxSizeGiB: 6.1,
        reasonCode: 'balanced_vision_tools',
      },
    ]
  }

  const installedByLower = new Map<string, string>()
  const installedByLibraryAlias = new Map<string, string>()
  if (ollama.status === 'running') {
    for (const item of ollama.installedModels) {
      const key = item.name.toLowerCase()
      if (!installedByLower.has(key)) {
        installedByLower.set(key, item.name)
      }
      const stripped = stripOfficialOllamaLibraryPrefix(key)
      if (stripped && !installedByLibraryAlias.has(stripped)) {
        installedByLibraryAlias.set(stripped, item.name)
      }
    }
  }

  const models: RecommendedLocalModel[] = specs.map((spec) => {
    const lowerId = spec.id.toLowerCase()
    let matched = installedByLower.get(lowerId) ?? null
    if (!matched && !lowerId.includes(':')) {
      matched = installedByLower.get(`${lowerId}:latest`) ?? null
    }
    if (!matched) {
      matched = installedByLibraryAlias.get(lowerId) ?? null
    }
    if (!matched && !lowerId.includes(':')) {
      matched = installedByLibraryAlias.get(`${lowerId}:latest`) ?? null
    }
    return {
      id: spec.id,
      role: spec.role,
      vision: spec.vision,
      approxSizeGiB: spec.approxSizeGiB,
      installed: matched !== null,
      installedName: matched,
      pullCommand: `ollama pull ${spec.id}`,
      reasonCode: spec.reasonCode,
    }
  })

  const firstInstalled = models.find((m) => m.installed)
  const primaryModelId = firstInstalled
    ? (firstInstalled.installedName ?? firstInstalled.id)
    : models[0]!.id

  return {
    tier,
    preferCloud,
    recommendedConcurrency,
    primaryModelId,
    models,
  }
}

/**
 * 创建带 TTL 缓存与单飞去重的 Model Autopilot 探测实例。
 */
export function createHardwareAutopilot(deps: HardwareAutopilotDeps = {}): HardwareAutopilot {
  const now = deps.now ?? (() => Date.now())
  const env = deps.env ?? process.env
  const hardwareTtlMs = deps.hardwareCacheTtlMs ?? DEFAULT_HARDWARE_CACHE_TTL_MS
  const ollamaTtlMs = deps.ollamaCacheTtlMs ?? DEFAULT_OLLAMA_CACHE_TTL_MS

  const hostDeps: HostHardwareDeps = {
    env,
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    ...(deps.arch !== undefined ? { arch: deps.arch } : {}),
    ...(deps.totalmem !== undefined ? { totalmem: deps.totalmem } : {}),
    ...(deps.cpus !== undefined ? { cpus: deps.cpus } : {}),
    ...(deps.execFile !== undefined ? { execFile: deps.execFile } : {}),
  }

  const ollamaDeps: OllamaProbeDeps = {
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
  }

  let hardwareCache: { value: HardwareSummary; at: number } | null = null
  let hardwareInFlight: Promise<HardwareSummary> | null = null
  let hardwareGen = 0

  const ollamaCache = new Map<string, { value: OllamaProbeResult; at: number }>()
  const ollamaInFlight = new Map<string, Promise<OllamaProbeResult>>()
  const ollamaGen = new Map<string, number>()
  let ollamaSeq = 0

  function setOllamaCache(origin: string, entry: { value: OllamaProbeResult; at: number }): void {
    ollamaCache.delete(origin)
    ollamaCache.set(origin, entry)
    while (ollamaCache.size > MAX_OLLAMA_CACHE_ORIGINS) {
      const oldest = ollamaCache.keys().next().value
      if (oldest === undefined) break
      ollamaCache.delete(oldest)
      if (!ollamaInFlight.has(oldest)) {
        ollamaGen.delete(oldest)
      }
    }
  }

  async function getHardware(refresh: boolean): Promise<HardwareSummary> {
    if (!refresh) {
      if (hardwareCache && now() - hardwareCache.at < hardwareTtlMs) {
        return hardwareCache.value
      }
      if (hardwareInFlight) {
        return hardwareInFlight
      }
    } else {
      hardwareCache = null
    }

    const gen = ++hardwareGen
    const promise = probeHostHardware(hostDeps)
      .then((summary) => {
        if (hardwareGen === gen) {
          hardwareCache = { value: summary, at: now() }
        }
        return summary
      })
      .finally(() => {
        if (hardwareInFlight === promise) {
          hardwareInFlight = null
        }
      })

    hardwareInFlight = promise
    return promise
  }

  async function getOllama(origin: string, refresh: boolean): Promise<OllamaProbeResult> {
    if (!refresh) {
      const cached = ollamaCache.get(origin)
      if (cached && now() - cached.at < ollamaTtlMs) {
        return cached.value
      }
      const existing = ollamaInFlight.get(origin)
      if (existing) {
        return existing
      }
    } else {
      ollamaCache.delete(origin)
    }

    const gen = ++ollamaSeq
    ollamaGen.set(origin, gen)

    const promise = probeLocalOllama(origin, ollamaDeps)
      .then((result) => {
        if (ollamaGen.get(origin) === gen) {
          setOllamaCache(origin, { value: result, at: now() })
        }
        return result
      })
      .finally(() => {
        if (ollamaInFlight.get(origin) === promise) {
          ollamaInFlight.delete(origin)
        }
        if (!ollamaCache.has(origin) && !ollamaInFlight.has(origin)) {
          ollamaGen.delete(origin)
        }
      })

    ollamaInFlight.set(origin, promise)
    return promise
  }

  async function detect(opts: HardwareAutopilotDetectOptions): Promise<HardwareAutopilotDetectResult> {
    const target = resolveLoopbackOllamaOrigin({
      ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
      ...(env.OLLAMA_HOST !== undefined ? { ollamaHost: env.OLLAMA_HOST } : {}),
    })
    if (target.kind === 'invalid') {
      return { ok: false, code: 'invalid_base_url' }
    }

    const refresh = opts.refresh === true
    const [hardware, ollama] = await Promise.all([
      getHardware(refresh),
      target.kind === 'loopback'
        ? getOllama(target.origin, refresh)
        : Promise.resolve<OllamaProbeResult>({
            status: 'remote_skipped',
            origin: null,
            version: null,
            versionWarning: null,
            installedModels: [],
          }),
    ])

    const recommendation = recommendLocalModels(hardware, ollama)
    const report: HardwareAutopilotReport = {
      detectedAt: new Date(now()).toISOString(),
      hardware,
      ollama,
      recommendation,
      localLlm: {
        currentConcurrency: opts.localLlm.currentConcurrency,
        locked: opts.localLlm.locked,
      },
    }
    return { ok: true, report }
  }

  return { detect }
}
