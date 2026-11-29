# Phase 16 实施计划：轻量会议录音转写闭环

- **对应规格**：[2026-11-29-meeting-transcription-design.md](../specs/2026-11-29-meeting-transcription-design.md)（已批准）
- **分支 / 工作树**：`feat/meeting-transcription`（`.superpowers/worktree-phase16-meetings`）
- **数据库 Schema**：无变更（保持 `SCHEMA_VERSION = 28`）

---

## 一、前后端统一 API 契约（Stream A 与 Stream C 严格对齐）

### 1. `GET /api/meetings/capabilities`
返回 `MeetingCapabilities`：
```ts
export type MeetingSttConnectionOption = {
  id: string
  name: string
  provider: string
  baseURL: string
  isDefault: boolean
  hasKey: boolean
}

export type MeetingSttConfigView = {
  baseURL: string
  model: string
  key: { set: boolean; masked: string; source: 'env' | 'file' | 'none' }
  locked: Array<'baseURL' | 'model' | 'apiKey'>
  configured: boolean
}

export type LocalWhisperCapability = {
  available: boolean
  engine: 'whisper-cli' | 'whisper' | null
  model: string | null
  hasFfmpeg: boolean
  needsModelPath: boolean
}

export type MeetingCapabilities = {
  demoMode: boolean
  maxAudioBytes: number
  maxTextChars: number
  stt: MeetingSttConfigView
  reusableConnections: MeetingSttConnectionOption[]
  localCli: LocalWhisperCapability
}
```

### 2. `PUT /api/meetings/config`
请求体：`{ baseURL?: string; model?: string; apiKey?: string }`
- 校验失败或字段被环境变量锁定时返回 `400 { error: string; code: 'invalid_stt_config' | 'locked'; fields?: Array<{ key: string; code: string }> }`。
- 成功返回 `200 { stt: MeetingSttConfigView }`。

### 3. `POST /api/meetings/transcribe`
请求体（`application/json`，总上限 `28 MiB`）：
- 文本/字幕模式：`{ mode: 'text'; text: string; format?: 'txt' | 'srt' | 'vtt' }`
- OpenAI 兼容 API 模式：`{ mode: 'api'; audioBase64: string; filename?: string; mimeType?: string; language?: string; source?: 'stt' | 'connection'; connectionId?: string }`
- 本机离线 CLI 模式：`{ mode: 'local_cli'; audioBase64: string; filename?: string; mimeType?: string; language?: string }`

响应 `200` (`MeetingTranscribeResult`)：
```ts
export type MeetingTranscribeResult = {
  transcript: string
  engine: 'text' | 'api' | 'whisper-cli' | 'whisper'
  format: string
  charCount: number
  truncated: boolean
}
```
错误码：`413 audio_too_large`、`400 unsupported_audio_format`、`400 invalid_audio_base64`、`400 invalid_language`、`400 stt_not_configured`、`400 stt_invalid_url`、`400 local_cli_unavailable`、`400 local_cli_needs_wav_or_ffmpeg`、`409 meeting_transcribe_busy`、`502 stt_provider_error`、`504 stt_timeout`。

### 4. `POST /api/meetings/summarize`
请求体：`{ transcript: string; titleHint?: string; meetingDate?: string; languageHint?: string }`
响应 `200` (`MeetingSummaryDraft`)：
```ts
export type MeetingDraftTodo = {
  title: string
  detail: string
  ownerHint: string
  dueHint: string
  duplicateOfExisting: boolean
}

export type MeetingSummaryDraft = {
  title: string
  meetingDate: string
  summary: string
  participants: string[]
  tags: string[]
  keyPoints: string[]
  decisions: string[]
  openItems: string[]
  todos: MeetingDraftTodo[]
  transcriptTruncated: boolean
}
```
错误码：`400 empty_transcript`、`400 meeting_summarize_demo_unsupported`、`409 meeting_summarize_in_progress`、`502 meeting_summarize_failed`。

### 5. `POST /api/meetings/commit`
请求体 (`MeetingCommitInput`)：
```ts
export type MeetingCommitTodoInput = {
  title: string
  detail?: string
  ownerBotId?: string | null
}

export type MeetingCommitInput = {
  title: string
  meetingDate?: string
  summary?: string
  participants?: string[]
  tags?: string[]
  keyPoints?: string[]
  decisions?: string[]
  openItems?: string[]
  transcript?: string
  todos?: MeetingCommitTodoInput[]
}
```
响应 `201` (`MeetingCommitResult`)：
```ts
export type MeetingCommitResult = {
  page: WikiPageDetail
  todosCreated: TodoRow[]
  todosSkippedDuplicate: number
}
```
错误码：`400 invalid_meeting_commit`、`400 empty_title`。

---

## 二、三路并行任务归属（文件完全正交）

### Task 1（Stream A）：Gateway 会议转写与沉淀引擎 + Wiki `session`
**归属文件**：
- 修改：`gateway/src/wiki/types.ts`、`gateway/src/wiki/tools.ts`
- 新建：`gateway/src/meetings.ts`、`gateway/src/meetings-api.ts`
- 修改：`gateway/src/server.ts`
- 新建：`gateway/test/meetings.test.ts`
- 修改：`gateway/test/wiki.test.ts`

### Task 2（Stream B）：Desktop Electron 精细纯音频麦克风权限
**归属文件**：
- 修改：`desktop/src/security.ts`、`desktop/src/main.ts`、`desktop/electron-builder.config.cjs`
- 修改：`desktop/test/security.test.ts`

### Task 3（Stream C）：Web `<MeetingNotesDialog />`、Today/Wiki 双入口、双语 i18n、样式与安全文档
**归属文件**：
- 修改：`web/src/types.ts`、`web/src/api.ts`、`web/src/components/Icons.tsx`
- 新建：`web/src/components/MeetingNotesDialog.tsx`
- 修改：`web/src/components/WikiDialog.tsx`、`web/src/components/FeedView.tsx`、`web/src/App.tsx`
- 修改：`web/src/index.css`、`web/src/i18n/en.ts`、`web/src/i18n/zh-CN.ts`
- 新建：`web/src/components/MeetingNotesDialog.test.tsx`
- 修改：`web/src/components/WikiDialog.test.tsx`、`web/src/components/FeedView.test.tsx`、`web/src/i18n/i18n.test.tsx`
- 修改：`docs/security.md`

---

## 三、全量验证、对抗审查与推送（Task 4）
1. 主控汇总运行 `pnpm typecheck`、`pnpm build` 与 Desktop + Gateway + Web 定向单测。
2. 派发 `research` 子代理对 `origin/main..HEAD` 执行全分支对抗式安全/并发/SSRF/权限/隐私与 UX 审查。
3. 修复全部审查发现并补充回归测试，复跑完整验证。
4. 更新 `linger_learning_report.md` 标记 Phase 16 完成，合入最新 `origin/main` 并推送 `HEAD:main`，清理工作树后进入 Phase 17。
