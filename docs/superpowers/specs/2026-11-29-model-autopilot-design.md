# Phase 15 设计规格：本机硬件探测与本地模型推荐（Model Autopilot）

- **状态**：已批准
- **分支 / 工作树**：`feat/model-autopilot`（`.superpowers/worktree-phase15-autopilot`）
- **日期**：2026-11-29
- **数据库 Schema 变更**：无（保持 `SCHEMA_VERSION = 28`）

---

## 1. 背景与目标

OpenSuperBot 已支持本地 `Ollama` 预设（[providers.ts](../../../gateway/src/providers.ts)，默认 `qwen3-vl:8b`、`http://localhost:11434/v1`）以及本地模型优先级信号量队列 `localLlmConcurrency`（[llm-queue.ts](../../../gateway/src/llm-queue.ts)，默认 `1`，上限 `8`）。但目前存在三处明显体验断点：

1. **盲选模型易卡死或 OOM**：用户首次在 `SetupWizard` 或 `ModelsDialog` 配置 Ollama 时，无法直观得知当前机器的内存/显存适合跑 4B、8B、14B 还是 30B+ 模型，8 GB 笔记本直接跑 `qwen3-vl:8b` 容易换页卡死，而 64 GB Apple Silicon 或 24 GB 独显机则浪费算力。
2. **不感知本机 Ollama 运行状态与已装模型**：即使用户本机已经拉好了 `qwen3-vl:8b`、`qwen3:14b` 等模型，向导仍只在测试失败后给出泛化错误，缺少一键选用已装模型或复制 `ollama pull` 命令的引导。
3. **本地并发推荐值写死为 `1`**：[SettingsDialog.tsx](../../../web/src/components/SettingsDialog.tsx) 中并发下拉框始终静态显示 `1（推荐）`，对 32 GB+ 统一内存或 24 GB+ 独显工作站过于保守，未按硬件能力给出差异化建议。

**Phase 15 目标（Model Autopilot）**：
- 在网关侧提供只读、跨平台、防 SSRF、零隐私泄露的本机硬件探测与本机 Ollama 探活能力，以及确定性五档模型/并发推荐引擎。
- 不由网关代执行长耗时 `ollama pull` 下载进程；聚焦「精准探测 + 已装发现 + 推荐模型/视觉开关/并发数一键套用 + `ollama pull` 一键复制」。
- 统一在 `SetupWizard`、`SettingsDialog`、`ModelsDialog` 三个入口落地，且对老网关、离线环境与环境变量锁定完全优雅降级。

---

## 2. 总体架构与接口契约

### 2.1 路由设计

在 `gateway/src/settings-api.ts` 的认证路由下挂载只读端点：

- **`GET /api/hardware/autopilot`**
  - **查询参数（可选）**：
    - `baseURL`：前端表单当前填写的 Ollama 地址（例如 `http://localhost:11434/v1`）。用于确定回环探活端口，或识别当前指向远端地址并安全跳过探活。
    - `refresh`：`1` 或 `true` 时跳过网关内存缓存，重新探测硬件与本机 Ollama 状态。
  - **独立于 `GET /api/setup`**：不拖慢首屏启动与既有 `/api/setup` 契约，不破坏现有前端与网关测试夹具。

### 2.2 响应结构（`HardwareAutopilotReport`）

```ts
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
```

> **隐私约束**：响应中**绝不包含**主机名（`os.hostname()`）、操作系统用户名、设备序列号、MAC 地址、本地文件路径或任何 API Key / Token。

---

## 3. 跨平台硬件探测引擎（`gateway/src/hardware-probe.ts`）

### 3.1 基础主机信息（纯 `node:os`，零子进程）
- `platform` = `os.platform()`，`arch` = `os.arch()`。
- `totalRamGiB` = `round1(os.totalmem() / 1024 ** 3)`。
- `cpuCores` = `os.cpus().length`（至少为 `1`）；`cpuModel` = 清洗首尾空白与控制字符后的 `os.cpus()[0]?.model ?? ''`。

### 3.2 GPU 与统一内存探测（只读、异步非阻塞、短超时、静态安全参数）
所有外部探测统一通过异步 `execFile`（**严禁 `exec` / shell 拼接，严禁同步阻塞事件循环**），参数硬编码为常量数组，单次命令超时 **`2000ms`**，`maxBuffer: 64 * 1024`，`windowsHide: true`，失败静默降级绝不抛未捕获异常：

1. **macOS Apple Silicon（`platform === 'darwin' && arch === 'arm64'`）**：
   - 若 `cpuModel` 为空或过于泛化，读取 `/usr/sbin/sysctl -n machdep.cpu.brand_string`（固定 `PATH: '/usr/sbin:/usr/bin:/bin'`）。
   - 判定 `memoryKind = 'unified'`，生成 1 条统一内存 GPU 记录：`{ name: chipName || 'Apple Silicon', vendor: 'apple', vramGiB: null, unified: true }`。
   - **有效显存预算**：`effectiveVramGiB = round1(totalRamGiB * 0.75)`（保留 25% 给 macOS、桌面壳与浏览器，防止 swap 卡死）。
2. **macOS Intel（`platform === 'darwin' && arch !== 'arm64'`）**：
   - 不把核显当大显存；默认 `memoryKind = 'cpu_only'`、`effectiveVramGiB = null`（保守降级）。
3. **Linux / Windows（`platform === 'linux' || platform === 'win32'`）**：
   - **NVIDIA 优先**：执行 `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`（Linux 固定安全 `PATH: '/usr/local/bin:/usr/bin:/bin'`；Windows 仅透传 `SystemRoot` 与现有 `PATH` 且 `shell: false`）。
     - 逐行解析 `name, memoryMiB`，忽略无效行或 0 MiB 行，转换为 `vramGiB = round1(memoryMiB / 1024)`，限制最多解析 16 张卡。
     - 若检出至少一张有效独显：`memoryKind = 'discrete_gpu'`，`effectiveVramGiB = round1(sum(vramGiB))`（多卡张量并行由 Ollama 自动切分）。
   - **Linux AMD ROCm 回退**：若 Linux 下 `nvidia-smi` 无结果，尝试执行 `rocm-smi --showmeminfo vram --json`（固定 `PATH: '/opt/rocm/bin:/usr/local/bin:/usr/bin:/bin'`），解析各卡 `VRAM Total Memory (B)`，转为 `vramGiB = round1(bytes / 1024 ** 3)`；有效则 `memoryKind = 'discrete_gpu'`、`vendor: 'amd'`。
   - **兜底**：均无有效独显时，返回 `memoryKind = 'cpu_only'`、`effectiveVramGiB = null`、`gpus: []`。

### 3.3 缓存与单飞去重（Single-Flight）
- **硬件探测缓存**：TTL `5 分钟`（300,000 ms）；相同时间窗口内并发请求共享同一个在飞 Promise（`hardwareInFlight`），避免重复拉起 GPU 子进程。`refresh=1` 时使旧缓存失效并重新探测。
- **Ollama 探活缓存**：按归一化回环 `origin` 分桶，TTL `5 秒`（5,000 ms），同样单飞去重；`refresh=1` 立即跳过缓存重探，保证用户在终端执行完 `ollama pull` 后点击「重新检测」能即时发现新模型。
- 所有系统探测器与 `fetchImpl` 均支持依赖注入，便于单元测试 100% 确定性覆盖全平台分支。

---

## 4. 本机 Ollama 安全探活与防 SSRF 边界

### 4.1 严格回环校验（`resolveLoopbackOllamaOrigin`）
Hardware Autopilot 度量的是**网关所在宿主机**的算力，把远端机器的 Ollama 模型列表拿来和本机显存做匹配既无意义又会引入 `GET` 端点 SSRF 风险。因此严格执行以下规则：

1. **默认目标（未传 `baseURL`）**：
   - 若环境变量 `OLLAMA_HOST` 存在，先兼容 Ollama 官方写法做归一化：`:port` → `http://127.0.0.1:port`；缺省 scheme 时补 `http://`；缺省端口时默认补 `11434`：
     - 若主机为 `0.0.0.0` 或 `[::]`（Ollama 常见的全网卡监听写法），安全归一化为 `http://127.0.0.1:<port>`。
     - 若主机为允许的回环地址，使用该归一化 `origin`。
     - 若 `OLLAMA_HOST` 指向非回环主机或格式非法，静默回退默认 `http://localhost:11434`。
   - 未设 `OLLAMA_HOST` 时使用 `http://localhost:11434`。
2. **显式传入 `?baseURL=...`**：
   - 若超过 `2048` 字符、含控制字符、非 `http:` / `https:`、包含 `username` 或 `password`（防凭证内嵌），视为非法并返回 `400 invalid_base_url`。
   - **回环主机白名单**：仅允许：
     - `localhost`
     - IPv4 `127.0.0.0/8`（拒绝 `169.254.0.0/16`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 与公网 IP）
     - IPv6 `[::1]` 与 IPv4 映射回环 `[::ffff:127.x.x.x]`（拒绝 `fe80::/10`、`fc00::/7` 等）
     - `0.0.0.0` / `[::]`（归一化为 `127.0.0.1`）
     - 容器宿主机别名：`host.docker.internal`、`host.containers.internal`
   - 合法 URL 但**不在回环白名单内**（例如局域网 `http://192.168.1.50:11434/v1` 或公网地址）：**不发起任何网络请求**，直接返回 `ollama: { status: 'remote_skipped', origin: null, version: null, versionWarning: null, installedModels: [] }`。
3. **固定路径与防滥用限制**：
   - 丢弃 `baseURL` 里的任意路径（如 `/v1`）、查询串与锚点，只保留 `origin`，拼接固定路径 `/api/version` 与 `/api/tags`。
   - `redirect: 'manual'`（绝不跟随 `3xx` 跳出回环）、`AbortSignal.timeout(1500)`、**不透传** `Authorization` / `Cookie` / 任何密钥头。
   - 流式读取响应体，严格截断上限 `256 KiB`（超过即中止读取并降级处理，防止内存放大）。

### 4.2 响应解析与版本提醒
- 并行请求 `/api/tags` 与 `/api/version`：
  - `/api/tags` 返回 `200` 且含合法 `models` 数组 → `status = 'running'`；若 `/api/tags` 非 `200` 或网络/超时异常，但 `/api/version` 也未成功 → `status = 'unreachable'`；若 `/api/version` 成功（`200` 且返回有效 `version` 字段）但 `/api/tags` 异常，仍可报 `running`（`installedModels: []`）。
  - 提取最多 `100` 个已装模型：清洗 `name`（去除控制字符、长度上限 200）、`size`（有限正整数）、`details.parameter_size`、`details.quantization_level`、`details.family`，按 `name` 字典序稳定排序。
  - **零原文透传（防本机端口响应泄露）**：只提取结构化字段（`version` 字符串与 `models` 列表中的模型名/数值元信息），**绝不**把 HTTP 响应原文或非预期文本回传给前端，即使目标回环端口上运行的是其他服务也不会泄露其响应内容。
- 解析 `version`（例如 `"0.12.7"`、`"v0.13.0-rc1"`）：比较主/次/修订号与 `[0, 12, 7]`；若严格小于 `0.12.7`，设置 `versionWarning = 'upgrade_for_vision_tools'`（对应 [providers.ts](../../../gateway/src/providers.ts) 中 `qwen3-vl` 对 Ollama 0.12.7+ 的要求）。

---

## 5. 五档推荐引擎（纯函数 `recommendLocalModels`）

### 5.1 档位判定规则

所有推荐模型均选择原生支持 **工具调用（Tool Calling）** 的 Ollama 官方标签：

| 档位 (`tier`) | 判定条件 | `preferCloud` | 推荐并发 (`recommendedConcurrency`) | 推荐模型清单（按优先级） |
| :--- | :--- | :---: | :---: | :--- |
| `cloud_recommended` | `memoryKind === 'cpu_only'` **或** `totalRamGiB < 9.5` **或** `effectiveVramGiB < 6` | `true` | `1` | 1. `qwen3:4b`（`primary`，非视觉，~2.6 GiB，`lightweight_fallback`） |
| `entry` | `6 <= effectiveVramGiB < 11`（如 8 GB 独显） | `false` | `1` | 1. `qwen3:8b`（`primary`，非视觉，~5.2 GiB，`entry_text_tools`）<br>2. `qwen3:4b`（`fast`，非视觉，~2.6 GiB，`fast_text_tools`） |
| `balanced` | `11 <= effectiveVramGiB < 20`（如 16–24 GB Apple Silicon、12–16 GB 独显） | `false` | `1` | 1. `qwen3-vl:8b`（`primary`，**视觉+工具**，~6.1 GiB，`balanced_vision_tools`）<br>2. `qwen3:8b`（`fast`，非视觉，~5.2 GiB，`fast_text_tools`）<br>3. 若 `effectiveVramGiB >= 15` 追加 `qwen3:14b`（`quality`，非视觉，~9.3 GiB，`strong_text_tools`） |
| `high` | `20 <= effectiveVramGiB < 44`（如 32–48 GB Apple Silicon、24–32 GB 独显） | `false` | `2` | 若 `effectiveVramGiB >= 26`：<br>1. `qwen3:30b-a3b`（`primary`，非视觉，~19 GiB，`fast_moe_tools`）<br>2. `qwen3-vl:8b`（`vision`，**视觉+工具**，~6.1 GiB，`balanced_vision_tools`）<br>3. `qwen3:32b`（`quality`，非视觉，~20 GiB，`flagship_local_tools`）<br>否则（`20–25.9 GiB`）：<br>1. `qwen3:14b`（`primary`，非视觉，~9.3 GiB，`strong_text_tools`）<br>2. `qwen3-vl:8b`（`vision`，**视觉+工具**，~6.1 GiB，`balanced_vision_tools`）<br>3. `qwen3:30b-a3b`（`fast`，非视觉，~19 GiB，`fast_moe_tools`） |
| `workstation` | `effectiveVramGiB >= 44`（如 64–128 GB Apple Silicon、48 GB+ / 多卡独显） | `false` | `4` | 1. `qwen3:32b`（`primary`，非视觉，~20 GiB，`flagship_local_tools`）<br>2. `qwen3:30b-a3b`（`fast`，非视觉，~19 GiB，`fast_moe_tools`）<br>3. `qwen3-vl:8b`（`vision`，**视觉+工具**，~6.1 GiB，`balanced_vision_tools`） |

> 注：`totalRamGiB < 9.5` 优先拦截（覆盖所有 8 GB 内存机器含 8 GB Apple Silicon），避免 8 GB 内存机误落入 `entry` 导致严重 swap；12 GB / 16 GB Linux 机器因内核保留往往上报 `11.5` / `15.5 GiB`，`9.5` 与 `11` 阈值已留足余量。

### 5.2 已装模型匹配与 `primaryModelId`
- **匹配规则**：对每条推荐模型 `rec.id`（小写比较），优先匹配 `installed.name.toLowerCase() === rec.id.toLowerCase()`；若 `rec.id` 不含 `:`，额外允许匹配 `${rec.id}:latest`；**绝不**把不同参数尺寸标签（如 `qwen3:4b` 与 `qwen3:32b`）错误交叉匹配。
- **`primaryModelId` 选择**：优先选用推荐列表中第一个 `installed === true` 的模型（保留真实 `installedName`），若都未安装则选用列表第一项 `models[0].id`。
- **拉取命令**：每条推荐项附带严格安全字符集生成的 `pullCommand: 'ollama pull <id>'`（仅来自内置常量清单，绝不拼接外部用户输入）。

---

## 6. 前端交互与三处入口设计

### 6.1 API 与类型层（`web/src/types.ts`、`web/src/api.ts`）
- 新增类型 `HardwareAutopilotReport` 等（与后端 JSON 契约一致）。
- 新增 `fetchHardwareAutopilot(opts?: { baseURL?: string; refresh?: boolean; signal?: AbortSignal }): Promise<HardwareAutopilotReport>`，使用现有 `getApiJson`（自动处理 `401 SignedOut` 与 `ApiError`）。

### 6.2 共享组件 `web/src/components/LocalModelAutopilot.tsx`
负责拉取（含 `AbortController` 卸载取消、`baseURL` 变更 `300ms` 防抖、请求序号防乱序回写、手动「重新检测」强制 `refresh: true`）并渲染两类视图：

1. **硬件与 Ollama 状态头**：
   - 硬件摘要行：芯片/显卡名（或 CPU 型号）+ 内存/有效显存预算 + 档位徽章（如 `推荐云端 API` / `入门本地` / `均衡本地` / `高配本地` / `工作站`）。
   - Ollama 状态行：
     - `running`：绿标显示「本机 Ollama 运行中（版本 + 已安装 N 个模型）」；若有 `versionWarning`，附一行升级提醒。
     - `unreachable`：中性提示「未检测到本机 Ollama（可先启动 Ollama，或点此重新检测）」。
     - `remote_skipped`：说明「当前地址非本机回环，本机硬件建议仅供参考，请点击测试连接验证远端服务」。
   - 右侧提供「重新检测」按钮（请求中禁用）。
2. **推荐模型与已装模型选择区**：
   - 若 `preferCloud === true`：给出柔和提示「当前设备更适合使用云端 API 获得流畅体验；如需离线本地运行，可尝试以下轻量模型」。
   - 列出 `recommendation.models`：每行显示模型名、角色标签（主推 / 视觉 / 极速 / 高质量）、看图支持标记、预估体积、简短原因（前端按 `reasonCode` 走 i18n）；
     - 已安装：显示「已安装」绿标 + 「使用此模型」按钮（当前已选中时高亮状态）。
     - 未安装：显示「使用此模型」按钮 + 「复制拉取命令」按钮（点击复制 `ollama pull <id>`，短时反馈「已复制」，若剪贴板 API 不可用则展示可手动复制的 `<code>` 文本）。
   - 若本机 Ollama 还装有不在推荐清单中的其他已装模型，折叠或紧凑列出（最多展示前 8 个 + 计数）供一键点选。
3. **优雅降级**：
   - 收到 `404`（老网关无此端点）时整个组件静默不渲染（返回 `null`）。
   - 收到 `401` 时调用 `onSignedOut?.()`。
   - 其他临时错误显示紧凑可重试提示，绝不阻塞用户手动填写模型与保存连接。

### 6.3 三个入口的集成方式

1. **`SetupWizard.tsx`（向导）**：
   - 在 `step === 'key'` 与 `step === 'model'` 且 `preset.id === 'ollama'` 时渲染 `<LocalModelAutopilot mode="wizard" baseURL={baseURL} selectedModel={model} onSelectModel={(id, vision) => ...} />`。
   - 特别地，在 `step === 'key'`（连接测试前）允许用户通过 Autopilot 卡片直接点选本机已装模型或硬件推荐模型（同步显示当前将用于测试的模型名），避免用户机器上装的是 `qwen3:14b` 或 `qwen3:4b` 却因写死测试 `qwen3-vl:8b` 而卡死在连接测试步。
   - 当用户从 Autopilot 点击选用某个模型时：更新 `model` 并记录 `visionOverride`（`boolean | undefined`），清除旧 `check` 状态；调用 `updateConnection(MAIN, ...)` 时把 `visionOverride` 一并写入（保证选 `qwen3:14b` 时关闭看图、选 `qwen3-vl:8b` 时开启看图）。
   - 当 `report.recommendation.recommendedConcurrency > 1` 且 `!report.localLlm.locked` 且 `report.localLlm.currentConcurrency !== recommendedConcurrency` 时，在 `model` 步提供勾选框（默认勾选）：「保存时同步将本地模型并发上限设为 {n}（按本机硬件推荐）」。保存连接成功后顺带调用 `saveSettings({ localLlmConcurrency })`（并发保存失败不阻断向导前进）。
   - **重要保护**：当用户在 `provider` 步刚选到 `Ollama` 时，如果用户尚未手动改过 `model` 且当前不是沿用旧连接，不强行覆盖用户输入；用户显式点击推荐模型按钮才替换 `model`。
2. **`SettingsDialog.tsx`（设置页）**：
   - 打开设置页时并发拉取 `fetchHardwareAutopilot()`（`404` 或失败时静默置 `null`，绝不报错也不阻断设置页加载）。
   - 在现有「本地模型并发」区块内：
     - 下拉框的「（推荐）」标注动态对齐 `autopilot?.recommendation.recommendedConcurrency ?? 1`（例如推荐为 `2` 时选项显示 `2（推荐）`，`1` 显示普通 `1`；若无探测结果完全保持原有 `1（推荐）` 文案，确保既有单测零破坏）。
     - 若拉取成功，在下拉框下方展示一行紧凑硬件与并发提示（芯片/显卡 · 内存/显存 · 推荐并发 `N`）；当当前并发 `!== N` 且 `!locked('localLlmConcurrency')` 时，提供「应用推荐并发（N）」一键按钮，点击后复用现有 `save({ localLlmConcurrency: N })` + `refreshLlmQueue()` 链路。
3. **`ModelsDialog.tsx`（模型连接管理）**：
   - 在 `ConnectionForm` 中，当 `draft.provider === 'ollama'` 时渲染 `<LocalModelAutopilot mode="compact" baseURL={draft.baseURL} selectedModel={draft.model} onSelectModel={(id, vision) => ...} />`。
   - 点击选用模型时：仅在 `!locked.has('model')` 时更新 `draft.model`，仅在 `!locked.has('vision') && vision !== undefined` 时更新 `draft.vision`，绝不触碰被环境变量锁定的字段。

---

## 7. 安全与隐私边界（同步更新 `docs/security.md`）

1. **只读硬件探测**：仅调用标准 `node:os` 与只读白名单命令（`sysctl` / `nvidia-smi` / `rocm-smi`），固定参数数组、`shell: false`、`2000ms` 硬超时、`64 KiB` 输出上限，不执行任意命令也不写入磁盘。
2. **零敏感标识**：不暴露主机名、用户名、硬件序列号、MAC 地址、文件路径或环境变量值。
3. **严格回环防 SSRF**：`GET /api/hardware/autopilot` 仅允许探测回环地址与容器宿主机别名，显式拒绝云元数据（`169.254.169.254` / `fe80::/10`）、局域网私有 IP 与公网地址；禁用 HTTP 重定向，响应体封顶 `256 KiB`，超时 `1500ms`，不发送任何凭证。
4. **认证与锁定尊重**：路由挂载在网关操作者认证之后；前端一键应用并发或模型时严格尊重环境变量锁定（`OPENSUPERBOT_LOCAL_LLM_CONCURRENCY`、`OPENSUPERBOT_MODEL`、`OPENSUPERBOT_VISION`）。

---

## 8. 测试与验收计划

1. **Gateway 单元测试（`gateway/test/hardware-probe.test.ts`）**：
   - 跨平台硬件探测：Apple Silicon（8 GB / 16 GB / 36 GB / 64 GB / 128 GB）、Intel Mac、Linux NVIDIA 单卡/多卡（8 GB / 12 GB / 24 GB / 48 GB）、Linux AMD ROCm、Windows NVIDIA、CPU-only、子进程失败与超时降级。
   - 推荐引擎五档边界与精确已装模型匹配（不误匹配不同参数规模 tag）、`primaryModelId` 优先命中已装项。
   - Ollama 探活与防 SSRF：默认回环、`OLLAMA_HOST=0.0.0.0:11434` 归一化、非回环/局域网/`169.254.169.254`/`fe80::1`/公网域名全部返回 `remote_skipped` 且零 `fetch` 调用、内嵌 `user:pass@localhost` 拒收、`redirect: 'manual'` 校验、`> 256 KiB` 响应截断保护、版本 `< 0.12.7` 警告、TTL 缓存与 `refresh=1` 强制重扫、并发单飞去重。
2. **Gateway API 测试（`gateway/test/settings.test.ts` 或独立 `hardware-api.test.ts`）**：
   - `GET /api/hardware/autopilot` 返回完整结构、含 `localLlm.currentConcurrency` 与 `locked` 状态、非法 `baseURL` 返回 `400`、不含敏感主机名。
3. **Web 单元测试**：
   - `web/src/components/LocalModelAutopilot.test.tsx`：硬件摘要、Ollama 运行中/未运行/远端跳过、已装与未装模型点击、复制命令与剪贴板降级、刷新与 `404` 静默隐藏、卸载中止请求。
   - `web/src/components/SetupWizard.test.tsx`：选 Ollama 展示推荐卡、一键选用同步 `model` + `vision`、勾选同步应用推荐并发保存设置。
   - `web/src/components/SettingsDialog.test.tsx`：动态推荐并发文案、一键应用推荐并发按钮、环境变量锁定时禁用、`404` 老网关优雅回退（既有测试全绿）。
   - `web/src/components/ModelsDialog.test.tsx`（或新增用例）：选 Ollama 展示紧凑推荐卡并尊重锁定字段。
   - `web/src/i18n/i18n.test.tsx`：中英文文案键完整性与 `fetchHardwareAutopilot` API 测试。
4. **全量构建与类型检查**：`pnpm typecheck`、`pnpm build`、`docs/security.md` 中文更新、全分支对抗安全审查。
