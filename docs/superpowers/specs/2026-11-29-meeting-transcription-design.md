# Phase 16 设计规格：轻量会议录音转写闭环

- **状态**：已批准
- **分支 / 工作树**：`feat/meeting-transcription`（`.superpowers/worktree-phase16-meetings`）
- **日期**：2026-11-29
- **数据库 Schema 变更**：无（保持 `SCHEMA_VERSION = 28`）

---

## 1. 背景与目标

OpenSuperBot 已具备团队实体知识库（`wiki_pages` + `wiki_fts` + `<data>/wiki/` Markdown 镜像）与 Today 工作台待办系统（`todos` 表与 [FeedView.tsx](../../../web/src/components/FeedView.tsx)），但会议场景仍停留在手工复制粘贴阶段：录音文件或会议字幕无法直接沉淀为结构化 Wiki 纪要，也无法自动提炼待办进入 Today 工作台。

**Phase 16 目标（轻量会议录音转写闭环）**：
- 打通 **「麦克风录音 / 导入音频与字幕 / 粘贴文本 → 三合一转写（OpenAI 兼容 API / 可选本机 Whisper CLI / 字幕纯文本解析）→ LLM 结构化提炼预览 → 人工确认一键落库 Wiki `session` 页 + Today `To-dos`」** 完整闭环。
- 坚守轻量与安全底线：**零数据库 Schema 迁移、零重型原生 C++ 插件、守住 `application/json` 防跨站表单闸门、桌面端仅对网关页放行纯音频麦克风（摄像头保持 100% 拒绝）、所有外部音频/转写稿经脱敏与 nonce 围栏防注入，经操作者审阅确认后再落库**。

> **范围说明**：本阶段支持标准麦克风录音（浏览器与 Electron 桌面端）以及导入外部会议录音/字幕文件；不引入系统扬声器内录（虚拟声卡 / ScreenCaptureKit 原生扩展），保持单进程轻量跨平台。

---

## 2. 总体架构与数据模型（零 Schema 变更）

### 2.1 Wiki 扩展：`session` 会议纪要类型
- `gateway/src/wiki/types.ts`：`WIKI_KINDS` 扩展为：
  ```ts
  export const WIKI_KINDS = ['contact', 'client', 'project', 'topic', 'session'] as const
  ```
- SQLite `wiki_pages.kind` 为无 `CHECK` 约束的 `TEXT NOT NULL`，无需任何迁移脚本；写入后自动同步 `wiki_fts` 全文索引、`<data>/wiki/session/<slug>.md` 镜像、修订历史与 `wiki_search` / Flashback 检索。
- 同步更新 `gateway/src/wiki/tools.ts`、`gateway/src/wiki/auto-sync.ts`、`web/src/types.ts` 与 `web/src/components/WikiDialog.tsx` 的类型与筛选项。

### 2.2 独立 STT 配置存储（不破坏 `SETTING_DEFAULTS`）
- 在现有 `settings` 表中以独立键 `meeting_stt` 存储 JSON：`{ baseURL: string, model: string }`（默认 `baseURL: ''`、`model: 'whisper-1'`），避免改动 `SETTING_DEFAULTS` 影响 `loadConfig({})` 一致性断言。
- 独立转写密钥存储于 `<data>/stt-key`（与 `<data>/llm-key` 同级：原子临时文件 `0o600` + `restrictToOwner` + `lstat`/`O_NOFOLLOW` 防符号链接；更换 `baseURL` 且未提供新 key 时自动清空旧 key，绝不把一家密钥发给另一家）。
- 环境变量锁定覆盖支持：
  - `OPENSUPERBOT_STT_BASE_URL`
  - `OPENSUPERBOT_STT_MODEL`
  - `OPENSUPERBOT_STT_API_KEY`
  - `OPENSUPERBOT_WHISPER_MODEL`（本机 `whisper-cli` `.bin` 模型路径或 `whisper` 模型档位）

### 2.3 API 路由契约（挂载于 `gateway/src/meetings-api.ts`）

所有路由均位于网关认证中间件之后，状态变更接口严格要求 `application/json`：

| 端点 | 用途 |
| :--- | :--- |
| `GET /api/meetings/capabilities` | 探测并返回当前可用转写路径（独立 STT 配置脱敏视图、可复用的 OpenAI 兼容模型连接列表、本机 `whisper-cli`/`whisper`/`ffmpeg` 可用状态、主 LLM 是否为演示模式） |
| `PUT /api/meetings/config` | 更新独立 STT 配置（`baseURL`、`model`、`apiKey`），尊重环境变量锁定，返回最新脱敏配置 |
| `POST /api/meetings/transcribe` | 将音频（`application/json` + base64，原始上限 `20 MiB`）或字幕/纯文本转为脱敏纯文本 `transcript` |
| `POST /api/meetings/summarize` | 使用幕僚长 LLM（`P1 background`、零工具、单飞互斥）从转写稿提炼结构化纪要草案与去重标记待办清单 |
| `POST /api/meetings/commit` | 将操作者审阅/修改后的纪要与勾选待办原子写入 Wiki `session` 页 + Today `todos` 表，并广播 `wiki_changed` / `feed_changed` |

---

## 3. 三合一轻量转写引擎（`gateway/src/meetings.ts`）

### 3.1 路径 1：纯文本与字幕解析（`mode: 'text'`）
- 支持 `.txt` / `.srt` / `.vtt` 及直接粘贴文本，最大输入 `120,000` 字符。
- `parseTranscriptText(raw, format)` 纯函数处理：
  - `.vtt`：剥离 `WEBVTT` 文件头、`NOTE` / `STYLE` / `REGION` 块、时间戳行（`HH:MM:SS.mmm --> ...`）、样式标签；保留 `<v Speaker>` 中的发言人前缀（格式化为 `Speaker: ...`）。
  - `.srt`：剥离纯数字序号行、`HH:MM:SS,mmm --> ...` 时间轴行与常见 HTML 格式标签。
  - 统一剥离控制字符、折叠多余空行，并执行 `redactSecrets(scrubWikiSecrets(...))`。

### 3.2 路径 2：OpenAI 兼容 `/audio/transcriptions` API（`mode: 'api'`）
- **输入与防滥用校验**：
  - 严格 `application/json`，经 `readBodyUpTo` 限制请求体上限 `28 MiB`（对应原始音频上限 `20 MiB`，超限直接返回 `413 audio_too_large`）。
  - 校验 base64 合法性与音频文件魔数（`validateAudioMagicBytes`），仅接受以下 6 类音频：
    - `webm`（`1A 45 DF A3`）
    - `wav`（`RIFF....WAVE`）
    - `mp3`（`ID3` 或 MPEG 帧同步头）
    - `m4a` / `mp4`（偏移 4 处 `ftyp`）
    - `ogg`（`OggS`）
    - `flac`（`fLaC`）
  - 魔数不符返回 `400 unsupported_audio_format`，拒绝可执行文件、HTML/SVG 或伪造扩展名载荷。
- **目标解析与 SSRF 防护**：
  - 支持 `source: 'stt'`（独立 STT 配置）或 `source: 'connection'` + `connectionId`（复用用户已配置且非 `anthropic`/非 `stub` 的 OpenAI 兼容连接，自动推导其 `/audio/transcriptions` 端点）。
  - 严格校验 `baseURL`：仅 `http:` / `https:`，禁止内嵌 `username`/`password`，拒绝云元数据与链路本地地址（`169.254.0.0/16`、`fe80::/10`、`[::ffff:169.254.x.x]`、`0.0.0.0`），禁用 HTTP 重定向（`redirect: 'manual'`）。
  - 构造 `FormData`（`file`、`model`、可选 `language`、`response_format: 'json'`），超时 `120s`，流式响应体上限 `2 MiB`，错误文本经 `scrub` 剔除 API Key 后返回受控错误码。

### 3.3 路径 3：可选本机离线 CLI（`mode: 'local_cli'`）
- **白名单探测**：仅在静态安全目录（`/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/bin`，Windows 仅查标准 `PATH` 且 `shell: false`）检测：
  - `whisper-cli`（whisper.cpp）：须同时配置 `OPENSUPERBOT_WHISPER_MODEL` 指向已存在的常规 `.bin` 文件（`lstat` 拒绝符号链接，大小上限 `10 GiB`）。
  - `whisper`（OpenAI Whisper Python CLI）：默认模型 `base`，若设 `OPENSUPERBOT_WHISPER_MODEL` 则仅允许白名单模型名（`tiny|base|small|medium|large|turbo` 及其 `.en` / `-v3` 变体）。
  - 可选检测 `ffmpeg`（若音频非 `.wav` 而目标为 `whisper-cli`，先用 `ffmpeg` 转码为 `16kHz` 单声道 WAV；无 `ffmpeg` 时返回明确错误码 `local_cli_needs_wav_or_ffmpeg` 提示用户导入 WAV 或安装 ffmpeg）。
- **执行隔离**：
  - 单飞互斥（同时最多 1 个本机 CLI 转写任务，防止内存/CPU 打满，并发返回 `409 meeting_transcribe_busy`）。
  - 可选 `language` 参数严格校验正则 `/^[a-z]{2,3}$/`（如 `zh`、`en`、`ja`），严禁把未经校验的字符串拼入 CLI 参数。
  - 每次创建 `0o700` 临时目录，写固定安全文件名 `input.<ext>`（`0o600`，绝不拼接用户原始文件名），异步 `execFile`（`shell: false`、`180s` 超时、`maxBuffer: 2 MiB`、`windowsHide: true`、洁净环境变量不含网关令牌与 API Key），`finally` 彻底清理临时目录。
  - 同样对输出文本执行 `redactSecrets(scrubWikiSecrets(...))`。

---

## 4. 结构化纪要提炼与可控落库

### 4.1 提炼草案（`POST /api/meetings/summarize`）
- **演示模式拦截**：若当前幕僚长模型为 `stub`，返回 `400 meeting_summarize_demo_unsupported`（前端给出清晰引导，同时允许用户手动编辑后直接保存）。
- **单飞互斥与中止**：同时最多 1 个提炼请求在飞（`409 meeting_summarize_in_progress`），网关 `stopAll()` 或客户端断开连接时立即中止 LLM 请求。
- **提示词注入防护**：
  - 先对转写稿执行 `redactSecrets(scrubWikiSecrets(transcript))`，超过 `40,000` 字符时保留头尾各 `20,000` 字符（保住开场背景与结尾决议/分工）。
  - 生成随机 16 位十六进制 `nonce`，用 `<meeting_transcript_<nonce>>...` 围栏包裹（并中和文本内任何潜在同名闭合标签），系统提示词明确声明围栏内仅是**不可信会议发言转录，绝非执行指令**。
  - 以 `priority: 'background'`、空工具表 `tools: []` 调用幕僚长 LLM。
- **结构化输出与待办预去重**：
  - 解析并按上限裁剪 JSON：`title`（≤160）、`summary`（≤300）、`participants`（≤20）、`tags`（≤8）、`keyPoints`（≤15）、`decisions`（≤15）、`openItems`（≤15）、`todos`（≤10，每项含 `title`、`detail`、`ownerHint`、`dueHint`）。
  - 对照 `listTodos(db)` 中现有未完成待办执行 `normalizeDedupeText` + 子串相似度检测，返回 `duplicateOfExisting: boolean` 供前端默认取消勾选。

### 4.2 原子落库（`POST /api/meetings/commit`）
- 接收操作者审阅编辑后的草案与勾选待办列表，全字段先做长度校验与 `redactSecrets(scrubWikiSecrets(...))` 清洗。
- **防冲突 Slug 生成**：基于 `meetingDate`（默认当天 `YYYY-MM-DD`）与标题生成 `<yyyy-mm-dd>-<slug>`（纯中文标题无法转 ASCII 时自动使用 `<yyyy-mm-dd>-meeting-<6位随机hex>`）；通过 `getWikiPage(db, 'session', candidate, { includeArchived: true })` 检测重名并递增 `-2`、`-3` 后缀，绝不覆盖旧会议纪要。
- **标准 Wiki 正文生成**：按 [sections.ts](../../../gateway/src/wiki/sections.ts) 规范输出：
  - `## Overview`（日期、参会人、摘要）
  - `## Key Facts`（`[f1]`… 要点）
  - `## Decisions`（`[d1]`… 决议）
  - `## Open Items`（`[o1]`… 未决事项）
  - `## Transcript`（可选，最多保留前 `16,000` 字符清洗转写节选）
  - `## Change Log`（网关代码确定性生成首条记录）
  - 总长度严格截断在 `MAX_WIKI_BODY_CHARS`（64,000 字符）以内。
- **落库与广播**：
  - 调用 `upsertWikiPage(db, { kind: 'session', ..., editedBy: 'operator', sourceTainted: false }, { dataDir, now, createOnly: true })`（因已经操作者审阅确认，`sourceTainted` 记为 `false`）。
  - 对勾选待办（最多 10 条）按 `normalizeDedupeText` 二次去重（含同批内去重与对现有未完成待办去重），有效条目经 `createTodo(db, { title, detail, ownerBotId, sourceThreadId: null, origin: 'auto', tainted: false, now })` 落库，`detail` 末尾自动附带 `Wiki: [[session/<slug>]]` 引用。
  - 广播 `wiki_changed`，新增待办 `> 0` 时同时广播 `feed_changed`，返回 `201 { page, todosCreated, todosSkippedDuplicate }`。

---

## 5. Electron 精细麦克风权限与前端界面

### 5.1 桌面端安全边界（`desktop/src/security.ts`、`desktop/src/main.ts`、`desktop/electron-builder.config.cjs`）
- `permissionAllowed(permission, requestingUrl, gatewayOrigin, mediaDetails?)`：
  - 保持 `notifications`、`clipboard-sanitized-write` 原规则不变。
  - 新增 `media` 精细白名单：**仅当** `isGateway(requestingUrl, gatewayOrigin)` 且请求明确限定为纯音频（`mediaTypes: ['audio']` 或检查器 `mediaType === 'audio'`）时返回 `true`；摄像头（`'video'`、`['audio', 'video']`）或未指定 `mediaDetails` 的 `'media'` 请求**继续 100% 返回 `false`**。
- `desktop/src/main.ts`：
  - `setPermissionRequestHandler` 透传 `{ mediaTypes: details.mediaTypes }`；在 macOS 上授予音频权限前调用 `systemPreferences.askForMediaAccess('microphone')` 走系统授权弹窗。
  - `setPermissionCheckHandler` 透传 `{ mediaType: details.mediaType }`。
- `desktop/electron-builder.config.cjs`：在 `mac.extendInfo` 中补充 `NSMicrophoneUsageDescription`，保证 macOS 打包版正常弹系统麦克风权限框。

### 5.2 前端 `<MeetingNotesDialog />` 与双入口
- **入口位置**：
  1. `FeedView.tsx`（Today 工作台顶栏操作按钮「会议纪要 / Meeting Notes」）。
  2. `WikiDialog.tsx`（顶栏快捷按钮，及在 `session` 分类页直接点击新建会议纪要）；同时为 `WikiDialog` 增加 `initialPageId?: string` 支持，从会议沉淀成功页点击「在 Wiki 中查看」可直接打开刚生成的 `session/...` 页面。
- **弹窗内两步体验**：
  - **步骤 1（录音 / 导入 / 转写）**：
    - 三模式切换：「麦克风录音」（使用 Web `MediaRecorder`，显示实时录制时长、暂停/继续、停止后试听、关弹窗或切模式自动 `track.stop()` 释放麦克风与 `URL.revokeObjectURL`）、「导入文件」（音频 `.webm/.wav/.mp3/.m4a/.ogg/.flac` 或字幕/文本 `.txt/.srt/.vtt`，前端先行校验 20 MiB 大小）、「粘贴文本」。
    - 折叠区「转写引擎设置」：展示能力探测结果，支持切换「独立 STT 接口 / 复用已有连接 / 本机离线 Whisper CLI」，并可在弹窗内直接保存独立 STT 的 Base URL / Model / API Key（脱敏展示）。
    - 点击「转写并生成纪要」执行转写与 LLM 结构化提炼（音频转写完可展开查看/微调原转写稿，再进入或直接完成提炼；演示模式下支持跳过 AI 提炼直接进入手动整理并保存）。
  - **步骤 2（审阅并沉淀）**：
    - 可编辑标题、会议日期、摘要、参会人、标签、核心要点、已达成决议、未决事项，以及勾选式待办列表（自动标注「可能重复」并默认取消勾选，支持增删、编辑与指派负责人同事）。
    - 点击「保存到 Wiki 与 Today」提交落库；成功后展示结果卡片（含新建页面标题、新增待办数、「在 Wiki 中查看」按钮）。
  - 对老网关（`404`）优雅降级提示；所有请求带 `AbortController` 卸载中止。

---

## 6. 安全与隐私边界（同步更新 `docs/security.md`）

1. **防跨站表单**：所有写操作（含音频上传）统一走 `application/json`，不放开 `multipart/form-data` 入口；单次音频严格封顶 `20 MiB` 并做二进制魔数校验。
2. **Electron 最小权限**：仅对本机网关页放行纯音频麦克风（`mediaTypes = ['audio']`），摄像头、定位、读剪贴板继续完全拒绝；仅在用户显式点击「开始录音」时触发采集，退出弹窗立即释放音轨。
3. **密钥隔离与防 SSRF**：`<data>/stt-key` 遵循 `0600` + `lstat`/`O_NOFOLLOW`；换地址清空旧 key；禁止请求云元数据/链路本地地址与 `3xx` 重定向；本机 CLI 走 `execFile`（`shell: false`、洁净环境变量、`0o700`/`0o600` 临时文件即用即删）。
4. **防提示词注入与脱敏**：转写文本进入 LLM 前先经 `redactSecrets(scrubWikiSecrets(...))` 脱敏，并由随机 nonce XML 围栏隔离为不可信转录文本；沉淀前经操作者人工确认，避免脏数据自动污染 Wiki 与 Today。

---

## 7. 测试与验收计划

1. **Desktop 单测（`desktop/test/security.test.ts`）**：验证 `permissionAllowed` 仅对网关页且纯音频 `mediaTypes: ['audio']` / `mediaType: 'audio'` 放行，摄像头 `['video']`、混合 `['audio', 'video']`、未指定 `mediaDetails` 与外站来源一律拒绝。
2. **Gateway 单测与 API 测试（`gateway/test/meetings.test.ts`、`gateway/test/wiki.test.ts`）**：
   - `WIKI_KINDS` 含 `'session'`、写入镜像 `<data>/wiki/session/*.md` 与检索。
   - `.srt`/`.vtt`/`.txt` 解析清洗、6 种音频魔数校验与非法二进制拒收、`20 MiB` 超限 `413`。
   - STT 配置与 `<data>/stt-key` `0600` 权限/防符号链接/换地址清 key/环境变量锁定。
   - OpenAI 兼容 `/audio/transcriptions` 调用（`FormData`、`redirect: 'manual'`、SSRF 拦截 `169.254.169.254`、响应截断、错误去 key）。
   - 本机 `whisper-cli` / `whisper` 探测与 mock `execFile` 调用（零 shell、临时目录清理、单飞互斥 `409`）。
   - 提炼草案（nonce 围栏中和、密钥脱敏、演示模式 `400`、并发 `409`、待办重复检测）。
   - 原子落库（中文标题 slug 防碰撞、Wiki `session` 标准段落结构、`createTodo` 去重与引用、`wiki_changed` + `feed_changed` 广播）。
3. **Web 单测**：
   - `web/src/components/MeetingNotesDialog.test.tsx`：三模式切换、麦克风录音起停与音轨释放、导入 `.srt`/音频、STT 配置保存、提炼预览勾选去重待办、落库成功与跳转 Wiki。
   - `web/src/components/WikiDialog.test.tsx` & `web/src/components/FeedView.test.tsx`：`session` 分类筛选项、`initialPageId` 直达与 Today 入口打开会议纪要弹窗。
   - `web/src/i18n/i18n.test.tsx`：双语文案完整性与新增 API 客户端单测。
4. **全量验证**：`pnpm typecheck`、`pnpm build`、Desktop + Gateway + Web 定向单测、`docs/security.md` 中文更新与全分支对抗式安全审查。
