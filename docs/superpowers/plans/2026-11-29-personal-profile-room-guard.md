# Phase 14 实施计划：个人工作画像（Personal Profile）与群聊防漏回钩子（`room-reply-guard`）

**日期：** 2026-11-29  
**规格文档：** `docs/superpowers/specs/2026-11-29-personal-profile-room-guard-design.md`  
**分支：** `feat/personal-profile-room-guard`

---

## 任务 1：操作者个人工作画像存储与干净对话建议引擎（`gateway/src/personal-profile.ts`）

**涉及文件：**
- 新建 `gateway/src/personal-profile.ts`：
  - 常量：`MAX_PROFILE_CHARS = 4_000`、`MAX_PROFILE_BYTES = 64 * 1024`。
  - `profilePath(dataDir)`、`readPersonalProfile(dataDir)`（`lstat` + `O_NOFOLLOW` + 64 KB 上限 + `\n` 规范化，防软链逃逸）、`writePersonalProfile(dataDir, content)`（校验 `<= 4,000` 字符，空内容安全删除且拒绝软链，非空原子 `tmp + rename` 落盘 `0o600`）。
  - `suggestPersonalProfile`：仅读取最近 30 天内未受污染的操作者纯文本消息（复用 `isTaintedUserText` 过滤 Feed/Idea/Goal/Space 受污染提示、排除寒暄与唤醒词，最多 60 条 / 6,000 字符）与未污染团队 Wiki 摘要（`archived_at IS NULL AND source_tainted = 0`，最多 15 条 / 2,000 字符）；经 `scrubWikiSecrets` 脱敏与随机 12 位 hex nonce 围栏包裹后，走 `llmQueue` `priority: 'low'` 单次生成 `{ draft, changes, hasChanges, sampledMessages }`，输出二次脱敏并限长 `<= 4,000`，绝不写盘。
- 修改 `gateway/src/prompts.ts`：`buildSystemPrompt` 新增 `personalProfile?: string`（紧接 `skillsSection` 后、`MEMORY.md` 前，经 `boundInstruction(..., MAX_PROFILE_CHARS, 'profile.md')` 保护）；`groupBriefing` 增加 `canPass?: boolean` 提示。
- 修改 `gateway/src/hub.ts`：在 `GatewayEvent` 新增 `{ type: 'profile_changed'; updatedAt: number | null }`。

---

## 任务 2：群聊防漏回钩子与网关挂载（`gateway/src/room-reply-guard.ts`、`agent.ts`、`server.ts`）

**涉及文件：**
- 新建 `gateway/src/room-reply-guard.ts`：
  - 导出 `ROOM_REPLY_PASS_TOKEN = '[NO_REPLY]'`、`MAX_ROOM_REPLY_NUDGES = 1`。
  - 实现纯函数 `isRoomPassReply(text)`（精确匹配 `[NO_REPLY]` / `PASS`，不误伤正常业务语句）与 `buildRoomReplyNudge(ctx)`（区分“空回复”与“误发静默标记”、区分“是否执行过工具”）。
- 修改 `gateway/src/agent.ts`：
  - `AgentDeps` 新增 `personalProfile?: string` 与 `roomReplyGuard?: { mode: 'required' | 'optional'; onPass?: () => void }`，`group` 增加 `canPass?: boolean`。
  - 追踪 `ranToolCall` 与 `roomReplyNudged`：
    - `optional` 且 `!botPostedVisible && !ranToolCall` 且命中 `isRoomPassReply(text)` 时静默收尾并回调 `onPass()`（不插消息气泡）；
    - `required` 或 `ranToolCall` 时若 `!botPostedVisible` 且为空回复或误发 `[NO_REPLY]`，执行最多 1 次不落库的内存纠偏重试；重试后仍无可见回复时输出清晰网关兜底提示，绝不静默丢失。
- 修改 `gateway/src/server.ts`：
  - `prepareTurnDeps` 读取 `readPersonalProfile(dataDir)` 注入 `personalProfile`；
  - `startGroupRound` 区分点名（全员 `mode: 'required'`）与未点名全员发问（非 Chief `mode: 'optional'` + Chief `mode: 'required'`，并在全员静默时动态调整 Chief 提示或对无 Chief 群的首位成员做 `required` 兜底）；
  - 挂载鉴权路由 `GET /api/profile`、`PUT /api/profile`（广播 `profile_changed`）与单实例互斥的 `POST /api/profile/suggest`（接入 `stopAll()` `AbortController`）。
- 新建 `gateway/test/personal-profile.test.ts` 与 `gateway/test/room-reply-guard.test.ts`：覆盖全部存储安全、污点过滤、建议只读不写盘、单次追回、静默礼让与全员静默兜底场景。

---

## 任务 3：设置页个人工作画像 UI、双语词条与安全文档（`web` + `docs/security.md`）

**涉及文件：**
- 修改 `web/src/types.ts` 与 `web/src/api.ts`：新增 `PersonalProfileSnapshot`、`PersonalProfileSuggestion`、`profile_changed` 事件类型，以及 `fetchPersonalProfile()`、`savePersonalProfile(content)`、`suggestPersonalProfile()`。
- 修改 `web/src/i18n/en.ts` 与 `web/src/i18n/zh-CN.ts`：新增 `settings.profile.*` 完整中英双语词条与参考模板骨架。
- 修改 `web/src/components/SettingsDialog.tsx` 与 `web/src/App.tsx`：
  - 在「设置」新增「个人工作画像」区块（多行编辑框、`N / 4,000` 字数计数、空态「填入参考模板」、「从近期对话整理建议」按钮、可审阅的变更要点 + 草稿预览 +「应用到编辑框 / 忽略」、保存按钮与状态反馈）；
  - 在 `App.tsx` 监听 `profile_changed` 刷新打开中的设置页画像（仅当本地未编辑脏态时静默同步，避免覆盖正在输入的内容）。
- 修改 `web/src/components/SettingsDialog.test.tsx`、`web/src/i18n/i18n.test.tsx` 与 `docs/security.md`：验证全交互链路、中英双语对齐，并以简体中文记录 `<data>/profile.md` 网关只读托管与群聊防漏回边界。
