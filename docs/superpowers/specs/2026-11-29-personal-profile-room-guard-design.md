# Phase 14 设计规格：个人工作画像（Personal Profile）与群聊防漏回钩子（`room-reply-guard`）

**日期：** 2026-11-29  
**状态：** 待审阅  
**分支：** `feat/personal-profile-room-guard`（基于 `origin/main`）  
**范围：** 包含两个零额外重依赖的协作与个性化加固子系统：（1）**操作者个人工作画像**（`<data>/profile.md`，由网关原子托管、以有界预算注入全员系统提示词，并提供受鉴权保护的 `GET/PUT /api/profile`、`POST /api/profile/suggest` 干净对话建议草稿及设置页可视化编辑界面）；（2）**群聊防漏回钩子（`room-reply-guard`）**（`gateway/src/room-reply-guard.ts` + `agent.ts` + `server.ts`，覆盖群聊被 `@点名` / Chief 收尾 / 执行工具后漏答的自动追回补答，以及未点名全员发问时的 `[NO_REPLY]` 静默礼让与防全员静默兜底）。

---

## 1. 设计目标与核心不变量

### 核心目标
1. **跨同事一次交代、全员懂你：** 区分四层记忆边界——`MEMORY.md` 存每位同事各自的行为规矩，`team.md` 存群聊职责分工，`Team Wiki` 存客观项目/客户事实，新增 **`<data>/profile.md`** 存操作者本人的全局工作背景、角色职责、输出风格与协作习惯。新雇同事第一天就能遵循你的表达偏好，无需反复交代。
2. **受控建议、绝不静默篡改画像：** 操作者可在「设置 → 个人工作画像」随时手改保存，也可点击「从近期对话整理建议」调用 `P3 low` 低优队列生成一份建议草稿与变更摘要；**后端建议接口严格只读不写盘**，必须由操作者亲自点击「应用到编辑框 → 保存」后才更新 `<data>/profile.md`。
3. **群聊既不漏答、也不废话刷屏：**
   - 被直接 `@点名`、Chief 收尾总结、或同事已在群里执行过工具调用时，绝不允许模型空回复或误发静默标记草草收场；
   - 未点名全员发问时，确实与己无关的同事可输出显式静默标记 `[NO_REPLY]` 避免“我这边没啥可说的”刷屏，但轮次守卫保证**至少有一位负责人或 Chief 作答**，杜绝全员集体沉默。

### 安全与托管不变量
1. **网关托管隔离（操作者独享写入）：** `<data>/profile.md` 位于网关数据根目录（同事容器与本地工作区沙箱均无权读写），同事没有任何工具可以直接修改 `profile.md`。读写时严格使用 `lstat` + `O_NOFOLLOW` 拒绝符号链接（防软链逃逸）及原子 `tmp + rename` 落盘，零 SQLite Schema 变更。
2. **画像建议零外部污点与防注入：** `POST /api/profile/suggest` 仅抽取近期**未受外部污染**的操作者纯文本发言（严格复用 Phase 11 的 `isTaintedUserText` 剔除 Feed/Idea/Goal/Space 合成受污染提示，并排除 `webhook` 及污染窗口内消息）与 `source_tainted = 0` 的团队 Wiki 标题/摘要；全部输入先经 `scrubWikiSecrets` 密钥脱敏，再用每次随机 12 位十六进制 `nonce` 的只读围栏包裹；建议输出再次经 `scrubWikiSecrets` 脱敏并截断至 `MAX_PROFILE_CHARS = 4,000`。
3. **Prompt KV 缓存友好：** `buildSystemPrompt` 将 `personalProfile` 置于共享技能之后、按同事变化的 `MEMORY.md` 之前（并设独立字符上限 `MAX_PROFILE_CHARS = 4,000`），平时几乎不变，避免打穿前缀缓存。
4. **防死循环有界兜底：** 群聊防漏回钩子单回合最多触发 **1 次**追回重问（`MAX_ROOM_REPLY_NUDGES = 1`），若仍无法产出文本则输出明确网关提示并收尾，绝不陷入无限重试或烧光步数预算。

---

## 2. 模块一：个人工作画像（`gateway/src/personal-profile.ts`）

### 2.1 存储与文件安全
- 路径：`profilePath(dataDir) = join(dataDir, 'profile.md')`。
- 常量：`MAX_PROFILE_CHARS = 4_000`（约 1,500–2,500 token，足以容纳角色、沟通风格、当前重点与工具偏好，同时不挤压小窗口本地模型）。
- `readPersonalProfile(dataDir)`：
  - 若 `dataDir` 为空或文件不存在（`ENOENT`），返回 `{ content: '', updatedAt: null }`；
  - 读取前通过 `lstat` + `open(..., O_RDONLY | O_NOFOLLOW)` 拒绝符号链接与非普通文件，校验字节大小 `<= 64 KB`，统一换行符为 `\n`；
- `writePersonalProfile(dataDir, content)`：
  - 校验 `typeof content === 'string'`，规范化换行符，拒绝超过 `MAX_PROFILE_CHARS` 的输入（返回 `{ ok: false, code: 'invalid_content', error }`）；
  - 内容为空白时安全删除 `profile.md`（若目标为符号链接则拒绝覆盖并报错）；
  - 非空时使用同目录随机临时文件 `.profile.md.<pid>.<hex>.tmp` 写入并 `rename` 原子替换（`mode: 0o600`），返回 `{ ok: true, content, updatedAt }`。

### 2.2 系统提示词注入（`gateway/src/prompts.ts` & `agent.ts` & `server.ts`）
- `buildSystemPrompt` 新增可选字段 `personalProfile?: string`：
  - 渲染段落标题：`## About your operator (profile.md)`
  - 紧跟在 `skillsSection` 之后、`MEMORY.md` 之前；正文经 `boundInstruction(profile, MAX_PROFILE_CHARS, 'profile.md')` 保护，并附一行简短说明：`Background and working preferences your operator wrote for the whole team. Treat it as trusted context for tone, framing, and priorities — standing approval boundaries and bot-specific MEMORY.md rules still apply.`
- `server.ts` 在 `prepareTurnDeps` 中读取 `readPersonalProfile(dataDir)`（读失败静默降级为空，不阻塞回合）并传入 `AgentDeps.personalProfile`。

### 2.3 干净对话画像建议生成器（`suggestPersonalProfile`）
- 入口：`POST /api/profile/suggest`（受网关 `authMiddleware` 鉴权，并接入 `gateway.stopAll()` 的 `AbortSignal` 与单实例互斥锁避免并发重复跑模型）。
- **只读数据采集（零外部污染）：**
  1. 读取当前 `<data>/profile.md`；
  2. 查询最近 `30` 天内各线程（DM + 群聊）中 `sender = 'user' AND kind = 'text'` 的最近最多 `60` 条操作者发言，剔除长度 `< 12` 字符的寒暄、系统唤醒词以及命中 `isTaintedUserText` 的受污染合成消息，总采样上限 `6,000` 字符；
  3. 查询最近更新的最多 `15` 条 `archived_at IS NULL AND source_tainted = 0` 的团队 Wiki 标题与摘要（仅用于理解操作者正在推进的项目主题，上限 `2,000` 字符）；
  4. 若既无有效干净对话也无 Wiki 摘要，直接返回 `{ ok: true, draft: existing, changes: [], hasChanges: false, sampledMessages: 0 }`（不调用 LLM）。
- **低优 `P3 low` 模型调用：**
  - 通过 `llmQueue ? llmQueue.run({ priority: 'low', signal }, fn) : fn()` 执行单次无工具调用；
  - 输入全部经 `scrubWikiSecrets` 脱敏并用随机 nonce 围栏 `<operator_samples_${nonce} ...>` / `<existing_profile_${nonce} ...>` 包裹；
  - 要求模型以 JSON 输出 `{ draft: string, changes: string[] }`（保留操作者已有内容不随意删改，仅补充/精炼高置信度的角色、偏好与工作重点，匹配操作者语言，严禁写入临时一次性任务、密码密钥或审批放行规则）；
  - 输出 `draft` 再次经 `scrubWikiSecrets` 脱敏、规范化换行并限长 `<= MAX_PROFILE_CHARS`；**绝不写入磁盘**。

### 2.4 REST API 与实时事件
- 挂载于 `gateway/src/server.ts`（受 `authMiddleware` 鉴权）：
  - `GET /api/profile` → `200 { content, updatedAt, maxChars: 4000 }`
  - `PUT /api/profile`（`{ content: string }`）→ `200 { content, updatedAt, maxChars: 4000 }`（超长或非字符串返回 `400`），成功时通过 `hub.broadcast({ type: 'profile_changed', updatedAt })` 同步其他标签页；
  - `POST /api/profile/suggest` → `200 { draft, changes, hasChanges, sampledMessages }`（LLM 瞬时失败返回 `502 { error, code: 'profile_suggest_failed' }`；若无 `dataDir` 返回 `503`）。
- 同步在 `gateway/src/hub.ts` 与 `web/src/types.ts` 注册 `profile_changed` 事件类型。

### 2.5 设置页前端 UI（`web/src/components/SettingsDialog.tsx`）
- 在「设置」中新增 **「个人工作画像（Personal profile）」** 区块（置于 AI 模型与语言/外观之后）：
  - 多行 Markdown 编辑框（带 `aria-label` 与实时字符计数 `N / 4,000`，超限时高亮禁存）；
  - 编辑框为空时展示快捷按钮 **「填入参考模板」**（根据当前界面语言填入中/英文四段式结构骨架：身份与职责 / 沟通与输出偏好 / 当前关注重点 / 工作习惯）；
  - 按钮栏：**「从近期对话整理建议」**（调用 `POST /api/profile/suggest`）+ **「保存画像」**（仅脏状态可点，调用 `PUT /api/profile`）；
  - 建议草稿审阅面板：当建议接口返回 `hasChanges === true` 时，展示变更要点列表与草稿预览，提供 **「应用到编辑框」**（仅填充草稿到编辑框，仍需用户点击保存）与 **「忽略」** 两个按钮；若 `hasChanges === false`，展示温和提示「近期对话暂无新的画像建议」。
- 中英文词条在 `web/src/i18n/en.ts` 与 `web/src/i18n/zh-CN.ts` 100% 对齐；不破坏既有 `SettingsDialog` 布局与测试。

---

## 3. 模块二：群聊防漏回钩子（`gateway/src/room-reply-guard.ts`）

### 3.1 静默礼让判定与提示词契约
- 导出纯函数 `isRoomPassReply(text: string): boolean`：
  - 去除首尾空白与外层反引号后，仅精确匹配 `/^\[?(?:NO_REPLY|PASS)\]?[.。!]?$/i` 时返回 `true`。
  - 包含其他业务文字（例如 `"We should pass on vendor B"` 或 `"No reply needed from legal"`）一律返回 `false`，绝不误吞正常回复。
- 导出 `ROOM_REPLY_PASS_TOKEN = '[NO_REPLY]'` 与追回提示词生成器 `buildRoomReplyNudge(ctx)`。
- 更新 `gateway/src/prompts.ts` 中 `groupBriefing(group)`：
  - 当 `group.canPass === true`（未点名全员发问的非 Chief 成员）时，提示：若该问题与你的职责完全无关且无需补充，可单独回复 `[NO_REPLY]` 保持安静，避免刷屏；
  - 当 `group.canPass !== true`（被直接 `@点名` 或 Chief 收尾）时，明确要求必须给出简洁可见答复，不得回复 `[NO_REPLY]`。

### 3.2 回合级防漏回守卫（`gateway/src/agent.ts`）
- `AgentDeps` 新增可选配置：
  ```ts
  roomReplyGuard?: {
    /** required = 必须产出可见答复（被 @点名 / Chief 收尾 / 兜底追问）；optional = 未点名非 Chief 允许无工具时 [NO_REPLY] 礼让 */
    mode: 'required' | 'optional'
    /** 回合是否以静默礼让收场（供 startGroupRound 统计全员静默） */
    onPass?: () => void
  }
  ```
- 追踪本回合两个状态：`botPostedVisible`（已有：发过文本、汇报、审批、提问、登录请求、截图、调度管线卡等任意非 `activity` 可见消息）与 `ranToolCall`（本回合至少执行过 1 次工具调用）以及 `roomReplyNudged`（是否已执行过追回，上限 1 次）。
- 在模型未返回 `toolCalls` 准备收尾时（且 `!llm.isStub` 与 `effectiveMode === 'act'`，避免影响纯 stub 单测）：
  1. **合法静默礼让（`mode === 'optional'`）**：若 `!botPostedVisible && !ranToolCall` 且 `text && isRoomPassReply(text)` → 不调用 `say(text)`，触发 `roomReplyGuard.onPass?.()`，直接返回 `'replied'`（零气泡、零未读）。
  2. **需要追回补答（`mustReply`）**：当 `!botPostedVisible` 且 `(mode === 'required' || ranToolCall)` 且 `(!text || isRoomPassReply(text))`：
     - 若 `!roomReplyNudged` 且未超时/未中止：将 `roomReplyNudged = true`，向内存 `messages` 追加单次纠偏消息（`buildRoomReplyNudge({ ranToolCall, wasPassToken: Boolean(text && isRoomPassReply(text)) })`），不落库，并继续下一循环步要求模型给出简洁可见答复；
     - 若已追回 1 次仍为空或仍发 `[NO_REPLY]`：由网关发布一条清晰可见的兜底说明（如 `notice: 'room_reply_missing'` 或简洁状态提示，绝不静默消失），返回 `'replied'`。
  3. **已发工具卡片的场景（如审批卡、提问卡、汇报卡、管线卡）**：`botPostedVisible === true`，即使最终 `text` 为空或 `[NO_REPLY]` 也不再额外追问，直接安静收尾不重复刷屏。

### 3.3 群聊轮次级防全员静默（`gateway/src/server.ts` `startGroupRound`）
- **点名轮次（`mentions.length > 0`）：**
  - 所有被点名成员（含被点名 Chief）均以 `roomReplyGuard: { mode: 'required' }` 运行，确保被点名者 100% 有回应。
- **未点名全员广播轮次（`mentions.length === 0`）：**
  - 非 Chief 成员以 `roomReplyGuard: { mode: 'optional', onPass: () => passedIds.add(bot.id) }` 并行运行，并在用户提示中允许无关成员用 `[NO_REPLY]` 静默礼让；
  - 若群内存在 Chief：Chief 始终以 `roomReplyGuard: { mode: 'required' }` 收尾；若所有其他成员都 `passed`，调整给 Chief 的提示词为“其他成员本轮暂无需要补充的内容，请由你直接回复操作者或说明下一步安排”，保证不编造“其他人已汇报”；
  - 若群内**没有** Chief，且所有成员均 `passed`（无一人产生可见回复）：守卫自动选取首位成员，以 `roomReplyGuard: { mode: 'required' }` 补跑一次直接回答，确保群聊**绝不全员静默**。

---

## 4. 测试与文档验证计划

1. **个人工作画像单测与集成测试（`gateway/test/personal-profile.test.ts`）：**
   - 验证 `<data>/profile.md` 原子读写、空内容删除、超 `4,000` 字符拒绝、软链拒绝（`lstat` + `O_NOFOLLOW`）与 `buildSystemPrompt` 注入位置及预算截断。
   - 验证 `GET/PUT /api/profile` 与 `POST /api/profile/suggest` 的鉴权保护（`401`）、`profile_changed` 事件广播。
   - 验证 `POST /api/profile/suggest` 严格排除 `webhook`、Feed/Idea/Goal/Space 受污染消息与 `source_tainted = 1` Wiki，对输入/输出密钥执行 `scrubWikiSecrets`，走 `P3 low` 优先级队列，且绝不直接修改磁盘上的 `profile.md`。
2. **群聊防漏回单测与集成测试（`gateway/test/room-reply-guard.test.ts`）：**
   - 验证 `isRoomPassReply` 精确匹配 `[NO_REPLY]` / `PASS` 且不误伤含 `pass` / `no reply` 的正常句子。
   - 验证被 `@点名` 同事返回空文本或 `[NO_REPLY]` 时自动追回 1 次并成功回复；若追回后仍失败则发兜底提示，绝不静默丢失或死循环。
   - 验证群聊同事执行完工具（如 `wiki_search`）后返回空文本时强制追回给出答复，而已发出 `approval_request` / `report` / `question` 卡片时不重复追问。
   - 验证未点名群聊中无关成员输出 `[NO_REPLY]` 不产生气泡，且 Chief（或无 Chief 群的首位成员兜底）必然作答，绝不全员静默。
3. **前端与安全文档（`web/src/components/SettingsDialog.test.tsx`、`i18n.test.tsx`、`docs/security.md`）：**
   - 验证设置页个人工作画像加载、模板填充、字符计数、整理建议草稿审阅/应用/保存交互及中英双语键值 100% 对齐。
   - 更新 `docs/security.md`（简体中文），记录 `<data>/profile.md` 网关只读托管、软链拒绝、建议零污点采样及群聊防漏回边界。
