# Phase 15 实施计划：本机硬件探测与本地模型推荐（Model Autopilot）

- **对应规格**：[2026-11-29-model-autopilot-design.md](../specs/2026-11-29-model-autopilot-design.md)（已批准）
- **分支 / 工作树**：`feat/model-autopilot`（`.superpowers/worktree-phase15-autopilot`）
- **数据库 Schema**：无变更（保持 `SCHEMA_VERSION = 28`）

---

## 任务拆解与并行归属

两个实施任务文件集合**完全正交**，可并行开发并通过统一类型契约对齐：

### Task 1：Gateway 硬件探测引擎、本机 Ollama 安全探活与 API（Subagent A）

**归属文件**：
- 新建：`gateway/src/hardware-probe.ts`
- 修改：`gateway/src/settings-api.ts`
- 新建：`gateway/test/hardware-probe.test.ts`
- 修改：`gateway/test/settings.test.ts`

**关键步骤（TDD 优先）**：
1. **定义导出类型与纯函数核心**（`gateway/src/hardware-probe.ts`）：
   - 导出与规格书 2.2 节逐字段一致的类型：`HardwareMemoryKind`、`HardwareGpuVendor`、`HardwareTier`、`HardwareSummary`、`OllamaInstalledModel`、`OllamaProbeStatus`、`OllamaProbeResult`、`RecommendedModelRole`、`RecommendedModelReasonCode`、`RecommendedLocalModel`、`HardwareRecommendation`、`HardwareAutopilotReport`。
   - `parseOllamaVersion(raw)` 与 `isVersionBelow(v, [0, 12, 7])`。
   - `resolveLoopbackOllamaOrigin(opts: { baseURL?: string; ollamaHost?: string })`：
     - 区分三种返回：`{ kind: 'loopback'; origin: string }`、`{ kind: 'remote_skipped' }`、`{ kind: 'invalid' }`。
     - 显式 `baseURL`：拒绝控制字符、`> 2048` 长度、非 `http:`/`https:`、内嵌 `username`/`password`；严格允许 `localhost`、IPv4 `127.0.0.0/8`、IPv6 `[::1]`、`[::ffff:127.x.x.x]`、`0.0.0.0`/`[::]`（规范为 `127.0.0.1`）、`host.docker.internal`、`host.containers.internal`；其余合法 http(s) 地址（含 `169.254.169.254`、RFC-1918 私有 IP、`fe80::/10`、`fc00::/7`、`.local`、公网域名）一律返回 `remote_skipped`。
     - 缺省 `baseURL`：解析 `OLLAMA_HOST`（兼容 `:11435`、`0.0.0.0`、`127.0.0.1:11434`、带 scheme 的 URL），非回环或非法时静默回退 `http://localhost:11434`。
   - `probeHostHardware(deps?)`：
     - 异步 `execFile`（`shell: false`、`timeout: 2000`、`maxBuffer: 64 * 1024`、`windowsHide: true`、静态安全 `PATH`）。
     - 支持 macOS Apple Silicon（统一内存 `effectiveVramGiB = round1(totalRamGiB * 0.75)`）、macOS Intel（`cpu_only`）、Linux/Windows `nvidia-smi`（多卡累加、上限 16 卡）、Linux `rocm-smi --showmeminfo vram --json`、兜底 `cpu_only`。
     - 清洗 `cpuModel` 与 GPU `name`（去除控制字符、裁剪长度上限 120）。
   - `probeLocalOllama(origin, deps?)`：
     - 并行调用 `${origin}/api/version` 与 `${origin}/api/tags`，强制 `redirect: 'manual'`、`AbortSignal.timeout(1500)`、零凭证头、流式字节上限 `256 * 1024`（超限即取消流并忽略）。
     - 严禁把原始响应体文本带入返回结构；最多提取 100 个已装模型，按 `name` 排序。
   - `recommendLocalModels(hardware, ollama)`：
     - 严格实现规格书 5.1 五档判定规则与 5.2 精确已装模型匹配逻辑（含无冒号标签兼容 `:latest`，禁止跨参数规模误匹配），并优先以首个已装推荐项作为 `primaryModelId`。
   - `createHardwareAutopilot(deps?)`：
     - 内置硬件缓存（5 分钟 TTL + 单飞去重）与 Ollama 按 `origin` 分桶缓存（5 秒 TTL + 单飞去重 + 桶数量上限 16 防内存增长），支持 `refresh: true`。
2. **挂载路由**（`gateway/src/settings-api.ts`）：
   - 在 `SettingsDeps` 增加可选 `hardwareAutopilot?: HardwareAutopilot`（便于测试注入），未提供时在 `mountSettings` 内创建默认实例（透传 `deps.env` 与 `deps.fetchImpl`）。
   - 新增 `GET /api/hardware/autopilot`：
     - 读取 `baseURL` 与 `refresh` 查询参数；`baseURL` 非法时返回 `400 { error: 'invalid_base_url' }`。
     - 读取当前 `resolveSettings(env, readSavedSettings(db)).values.localLlmConcurrency` 与 `lockedKeys(env).has('localLlmConcurrency')`，拼装 `localLlm` 字段返回完整 `HardwareAutopilotReport`。
3. **测试与验证**：
   - `gateway/test/hardware-probe.test.ts` 覆盖全平台探测、五档推荐、已装匹配、回环防 SSRF、字节截断、版本警告、缓存与单飞去重。
   - `gateway/test/settings.test.ts` 覆盖 `/api/hardware/autopilot` 接口行为、锁状态、非法 `baseURL` 400、远端跳过与零主机名泄露。

---

### Task 2：Web 共享组件、三处入口集成、样式、双语 i18n 与安全文档（Subagent B）

**归属文件**：
- 修改：`web/src/types.ts`、`web/src/api.ts`
- 新建：`web/src/components/LocalModelAutopilot.tsx`
- 修改：`web/src/components/SetupWizard.tsx`、`web/src/components/SettingsDialog.tsx`、`web/src/components/ModelsDialog.tsx`
- 修改：`web/src/index.css`
- 修改：`web/src/i18n/en.ts`、`web/src/i18n/zh-CN.ts`
- 新建：`web/src/components/LocalModelAutopilot.test.tsx`
- 修改：`web/src/components/SetupWizard.test.tsx`、`web/src/components/SettingsDialog.test.tsx`、`web/src/components/ModelsDialog.test.tsx`（若存在则补充，否则新建）、`web/src/i18n/i18n.test.tsx`
- 修改：`docs/security.md`

**关键步骤（TDD 优先）**：
1. **类型与 API**：
   - 在 `web/src/types.ts` 补齐 `HardwareAutopilotReport` 等全部类型。
   - 在 `web/src/api.ts` 实现 `fetchHardwareAutopilot(opts?: { baseURL?: string; refresh?: boolean; signal?: AbortSignal })`，拼接安全查询串并走 `getApiJson`。
2. **共享组件 `LocalModelAutopilot.tsx`**：
   - 支持 `mode: 'wizard' | 'compact'`、`baseURL?: string`、`selectedModel?: string`、`disabled?: boolean`、`onReport?: (report: HardwareAutopilotReport | null) => void`、`onSelectModel?: (modelId: string, vision?: boolean) => void`、`onSignedOut?: () => void`。
   - 具备卸载 `AbortController`、`baseURL` 防抖（300ms）、请求序号防乱序回写、手动「重新检测」、`404` 静默返回 `null`、`401` 触发 `onSignedOut`、非 `404` 报错展示可重试提示。
   - 渲染硬件摘要、档位徽章、本机 Ollama 状态（含 `< 0.12.7` 版本提醒与 `remote_skipped` 提示）、云端优先温和提醒、推荐模型卡片（已安装绿标 + 一键选用 + 未安装复制 `ollama pull` 命令与无剪贴板降级）、其他本机已装模型紧凑列表（上限 8 项）。
3. **三处入口接入**：
   - `SetupWizard.tsx`：选 Ollama 时在 `key` 步和 `model` 步展示 `<LocalModelAutopilot mode="wizard" />`；在 `key` 步展示当前选中用于测试的模型，点击推荐/已装模型同步更新 `model` 与 `visionOverride`；在 `model` 步若推荐并发 `> 1` 且未锁定且与当前值不同，提供默认勾选的“保存时同步应用推荐本地并发”复选框，并在保存连接后平滑写入 `localLlmConcurrency`（不阻塞向导）。
   - `SettingsDialog.tsx`：并发拉取 `fetchHardwareAutopilot`（`404` 或出错静默回退 `null`）；动态调整并发下拉框「（推荐）」标注；展示紧凑本机硬件摘要与未锁定时的「应用推荐并发（N）」一键按钮，保存后刷新 `/api/llm-queue`。
   - `ModelsDialog.tsx`：`ConnectionForm` 中当 `draft.provider === 'ollama'` 时渲染 `<LocalModelAutopilot mode="compact" />`，点击选用模型时严格跳过 `locked` 字段。
4. **双语文案、样式与安全文档**：
   - 同步补齐 `en.ts` 与 `zh-CN.ts` 全部键。
   - 在 `web/src/index.css` 新增 `.autopilot-*` 样式，风格与 `.settings-local-llm` / `.conn-*` 保持一致并适配深浅主题。
   - 在 `docs/security.md` 补充简体中文「本机硬件探测与本地模型推荐（Model Autopilot）」安全边界章节。

---

### Task 3：全分支验证、对抗安全审查、修复与推送

1. 主控汇总运行 `pnpm typecheck`、`pnpm build` 与全部受影响 Gateway + Web 测试套件。
2. 派发 `research` 子代理对整个 `origin/main..HEAD` 分支做对抗式安全、并发、SSR/SSRF、隐私与前端竞态审查。
3. 修复审查发现的全部问题并补充回归测试，复跑完整验证。
4. 更新 [linger_learning_report.md](file:///Users/qingmacbookpro/.gemini/antigravity/brain/64ad7895-c7cb-4f01-a967-6a6b597729d0/linger_learning_report.md) 标记 Phase 15 完成。
5. 若 `origin/main` 有新提交则先在工作树合入再验证，随后 `git push origin HEAD:main`，清理工作树与临时分支。
