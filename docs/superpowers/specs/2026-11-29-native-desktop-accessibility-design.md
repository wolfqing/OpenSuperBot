# Phase 17 设计规格：显式 Opt-in 原生桌面无障碍控制与切窗自动礼让焦点

- **状态**：已批准
- **分支 / 工作树**：`feat/native-desktop-accessibility`（`.superpowers/worktree-phase17-desktop-ax`）
- **日期**：2026-11-29
- **数据库 Schema 变更**：`v28 → v29`（`bots` 表新增 `desktop_ax_enabled` 与 `desktop_ax_apps_json` 两列，与既有 `shell_enabled` 同构）

---

## 1. 背景与目标

OpenSuperBot 的每位同事已拥有隔离的浏览器与文件工作区，但在本机模式下若需协助操作原生桌面应用（如备忘录、表格、Finder、原生文档软件等），目前缺少受控的无障碍控制路径。同时，桌面自动化属于极高敏感能力，必须坚守以下安全底线：

1. **绝不默认打通日常个人浏览器**（继续守住独立浏览器 profile 隔离原则）；
2. **默认关闭、按同事显式 Opt-in + 应用白名单授权**；
3. **不打断人类操作者**：用户切换窗口工作时必须**自动礼让焦点**并立即停手，绝不强抢前台窗口；
4. **防自我审批与防密码泄露**：代码级硬拦截 OpenSuperBot 自身窗口、密码管理器、终端与系统设置，跳过所有密码输入框；
5. **零原生 C++ 编译依赖**：沿用 `nodeGypRebuild: false` 的轻量打包原则，在 macOS 提供完整 JXA Accessibility 读写、Windows 提供 PowerShell UIAutomation 只读/焦点检测、Linux 诚实降级禁用。

---

## 2. 数据库与配置模型（Schema `v29`）

在 `gateway/src/db.ts` 的 `MIGRATIONS` 末尾新增第 29 步迁移（`SCHEMA_VERSION = 29`）：

```sql
ALTER TABLE bots ADD COLUMN desktop_ax_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bots ADD COLUMN desktop_ax_apps_json TEXT NOT NULL DEFAULT '[]';
```

- 仅在 `computerKind === 'local'` 本机模式生效；Docker 容器模式始终视为 `enabled: false, available: false, whyCode: 'container_mode'`。
- 新增存储辅助函数：
  - `getBotDesktopAx(db, botId): { enabled: boolean; allowedApps: string[] }`
  - `setBotDesktopAx(db, botId, patch: { enabled?: boolean; allowedApps?: string[] }): boolean`

---

## 3. 安全硬红线（代码级确定性策略）

### 3.1 不可绕过硬拦截黑名单（`isBlockedDesktopApp`）
按归一化应用名（去除 `.app` / `.exe` 与大小写）与 Bundle ID 双重匹配，**既禁止加入白名单，也在每次工具调用与冻结审批执行瞬间强制拦截**：

| 类别 (`blockCategory`) | 覆盖范围 |
| :--- | :--- |
| `personal_browser` | Chrome / Google Chrome / Chromium / Safari / Firefox / Arc / Microsoft Edge / Brave / Opera / Vivaldi / Orion / Zen Browser / Tor Browser / DuckDuckGo / Waterfox / LibreWolf 及对应 Bundle ID |
| `password_manager` | 1Password / Bitwarden / KeePassXC / KeePass / Dashlane / LastPass / Enpass / NordPass / Proton Pass / Keychain Access / Apple Passwords 及对应 Bundle ID |
| `terminal_or_system` | Terminal / iTerm / iTerm2 / Warp / Alacritty / kitty / WezTerm / Ghostty / Hyper / Tabby / Windows Terminal / PowerShell / cmd / System Settings / System Preferences / Activity Monitor / Disk Utility / Console / Script Editor / Automator / Shortcuts / Task Manager / Registry Editor 及对应 Bundle ID |
| `self_app` | `OpenSuperBot` / `io.github.wolfqing.opensuperbot` / `Electron`（**严防失控同事通过原生桌面操控 OpenSuperBot 自身窗口点击「批准」按钮**） |

### 3.2 白名单归一化（`normalizeAllowedDesktopApps`）
- 上限 `20` 个应用、单名上限 `80` 字符、去控制字符与首尾空白、大小写不敏感去重。
- 若包含任何命中硬黑名单的应用，直接拒绝整个修改并返回结构化错误 `code: 'desktop_ax_app_blocked'`（携带被拒应用名与类别）。

### 3.3 零代码注入与密码框保护
- 所有外部驱动调用均使用异步 `execFile`（`shell: false`、固定系统可执行路径、`10s` 超时、`512 KiB` 输出上限、洁净最小环境变量），脚本主体为**100% 静态常量**，所有参数一律以 JSON 写入子进程 `stdin`（**严禁**将应用名、文本或元素标题拼入 JXA / PowerShell 源码，也不暴露在 `ps` 命令行参数中）。
- `desktop_inspect_app` 遍历无障碍树时：
  - 最大深度 `6`、最多返回 `150` 个可见控件、单字段截断 `200` 字符；
  - 遇到 macOS `AXSecureTextField` 或 Windows `IsPassword === true` 控件时**严禁读取其值**（统一标记 `isPassword: true` 且 `value: ''`），写操作亦拒绝触碰密码控件；
  - 所有返回文本先经 `redactSecrets` 脱敏，并将本回合标记为 `tainted = true`（遵循既有外部数据单调污点传播）。
- `desktop_type` 与 `desktop_inspect_app` 加入 `gateway/src/diagnostics.ts` 的 `CONTENT_BEARING_TOOLS`，确保不将用户输入或桌面文本泄露进脱敏诊断包。

---

## 4. 跨平台零编译驱动（`gateway/src/desktop-ax.ts`）

| 平台 | 驱动实现 | 探测方式 | 支持能力 |
| :--- | :--- | :--- | :--- |
| **macOS (`darwin`)** | `/usr/bin/osascript -l JavaScript` 静态 JXA + System Events Accessibility | 检查 `Application('System Events').UIElementsEnabled()`（不篡改系统设置） | 完整支持：列应用、读无障碍树、前台焦点检测、温和切焦、点击、输入、按键（未授权时返 `whyCode: 'mac_accessibility_permission_required'`） |
| **Windows (`win32`)** | `powershell.exe -NoProfile -NonInteractive -Command` 静态 .NET `UIAutomationClient` | 校验 PowerShell 与 UIA 程序集加载 | 只读观察与前台焦点检测（`writeSupported: false, whyCode: 'windows_read_only'`；所有写动作诚实返回 `desktop_ax_write_unsupported`） |
| **Linux (`linux`) 及其他** | 无 | 平台判定 | 诚实降级（`available: false, writeSupported: false, whyCode: 'platform_unsupported'`） |

---

## 5. 切窗自动礼让焦点机制（Focus Yield & Lease）

全局维护单进程互斥租约 `DesktopFocusManager`（租约空闲 TTL `30s`），确保全机同一时刻最多 1 位同事持有原生桌面操作权：

1. **写操作前实时焦点复核（`desktop_click` / `desktop_type` / `desktop_press`）**：
   - 若另一位同事正持有活跃租约 → 返回 `{ ok: false, yielded: true, reason: 'another_bot_active' }`。
   - 执行前瞬间实时查询当前系统前台应用 `frontmostApp()`：
     - 若当前前台应用与目标白名单应用**不一致**（说明操作者已切换到其他软件工作）→ **立即释放租约、绝不强抢焦点**，记录礼让时间并广播 `desktop_ax_status` 事件，返回 `{ ok: false, yielded: true, reason: 'operator_focus_yield' }`（**绝不向 LLM 泄露处于黑名单中的当前前台敏感应用名**）。
     - 若一致 → 刷新租约并继续执行。
2. **温和切焦（`desktop_focus_app`）**：
   - 仅当实时 `frontmostApp()` 为 `null`（空桌面）、已等于目标白名单应用、或等于 `OpenSuperBot`（操作者正在 OpenSuperBot 窗口内下达指令）时，才允许激活该白名单应用；
   - 若操作者正在任意其他外部应用中工作（如个人 Chrome、VS Code、终端等），**同样立即礼让中止而不打断用户**。
3. **一键急停**：操作者在 `ComputerPanel` 关闭某同事的桌面无障碍开关、或从白名单移除该应用时，立即释放该同事持有的焦点租约。

---

## 6. 高危写操作冻结审批护栏（`desktop_ax_guardrail`）

复用 Phase 12 的 `approvals.execution_json` 冻结执行框架与 `ApprovalChip` 卡片（`canRemember = false`，不可编辑冻结载荷，永不允许“记住以后自动放行”）：

### 6.1 冻结载荷结构
```ts
export type DesktopAxGuardrailTool = 'desktop_click' | 'desktop_type' | 'desktop_press'

export type DesktopAxRiskCode =
  | 'desktop_shortcut'
  | 'desktop_submit_action'
  | 'desktop_destructive_action'
  | 'desktop_purchase_action'

export type FrozenDesktopAxGuardrailExecution = {
  kind: 'desktop_ax_guardrail'
  tool: DesktopAxGuardrailTool
  appName: string
  args: Record<string, unknown>
  riskCode: DesktopAxRiskCode
}
```

### 6.2 确定性触发规则（`evaluateDesktopAxGuardrail`）
- **`desktop_press`**：
  - 仅允许零修饰键的安全导航按键直接执行（`Tab`、`Escape`、`ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight`、`PageUp`、`PageDown`、`Home`、`End`）；
  - 含任意修饰键（`cmd`、`ctrl`、`alt`、`shift`）或 `Space`、`Return` / `Enter`、`Delete` / `Backspace` 及其他非导航键 → 必进冻结审批（`desktop_shortcut` / `desktop_destructive_action` / `desktop_submit_action`），防止通过 `Tab` + `Space` 绕过按钮点击审批。
- **`desktop_type`**：
  - 拒绝制表符与控制字符及超长文本（上限 `4,000` 字符）；
  - `submit === true`、文本包含 `\r`/`\n`/`\u0003`、或目标控件文案命中敏感提交/支付/删除词 → 必进冻结审批；普通文本输入（非密码框）在白名单 + 焦点匹配前提下直接执行。
- **`desktop_click`**：
  - 按 `path` 定位时必须在当前回合先经 `desktop_inspect_app` 检查且验证目标控件未发生 UI 位移（角色/标题/描述一致）；省略 `path` 时必须提供非空 `title` 或 `description`（禁止纯 `role` 定位）并做精确匹配；
  - 目标控件标题/描述/角色命中中英文高危词表（支付/结账/购买/订阅/转账 → `desktop_purchase_action`；删除/移除/清空/销毁/注销/退出/卸载/覆盖 → `desktop_destructive_action`；发送/提交/发布/确认发送/群发/授权/同意权限 → `desktop_submit_action`）→ 必进冻结审批；普通安全按钮点击在白名单 + 焦点匹配前提下直接执行。

### 6.3 批准执行瞬间的四重复核（`server.ts` `settleApproval`）
操作者点击批准后，网关从 `approvals.execution_json` 取出冻结参数执行前**必须再次复核**：
1. 网关仍为 `local` 模式且该同事 `desktop_ax_enabled === 1`；
2. `appName` 仍不在硬黑名单（含实时运行进程 Bundle ID 核验）且仍在白名单中；
3. 平台支持写操作（macOS 已通过 `AXIsProcessTrusted()` 授权）；
4. 实时 `frontmostApp()` 复核（`verifyOrYieldForApprovedWrite`）：
   - 若当前前台已为 `appName` 且非拦截应用 → 直接续租并执行；
   - 若当前前台为 `OpenSuperBot`（操作者刚在 OpenSuperBot 窗口内点击「批准」）或空桌面 → 温和切回 `appName` 并轮询确认前台已真正落回 `appName` 后再执行（未能落回则安全礼让中止，绝不向 OpenSuperBot 或错误窗口发送按键）；
   - 若操作者在决定期间已切去其他外部应用（如个人 Chrome、VS Code 等）→ 绝不抢焦，立即安全礼让失败（`operator_focus_yield`），并在执行结束后立即释放焦点租约。

---

## 7. Agent 工具表与网关 HTTP 接口

### 7.1 同事工具表（仅当 `computerKind === 'local' && bot.desktop_ax_enabled === 1 && desktopAx.available` 时注入）
1. `desktop_list_apps`（只读）：列出当前运行且不在黑名单的可见桌面应用与该同事白名单。
2. `desktop_inspect_app`（只读，标记 `tainted`）：读取白名单目标应用前台窗口的精简无障碍元素树（跳过密码框）。
3. `desktop_focus_app`（受控礼让）：温和激活白名单应用（用户正在其他外部应用工作时礼让）。
4. `desktop_click`（受控写 + 礼让 + 高危冻结审批）：按元素路径/标题/角色点击目标控件。
5. `desktop_type`（受控写 + 礼让 + 禁密码框 + 提交冻结审批）：向目标文本控件输入内容。
6. `desktop_press`（受控写 + 礼让 + 快捷键/回车/删除冻结审批）：发送允许列表内的按键。

> 在提示词 `prompts.ts` 中简明声明上述原生桌面能力、白名单边界与遇 `operator_focus_yield` 必须立刻停手告知操作者的纪律。

### 7.2 网关 HTTP 接口
- **扩展 `GET /api/bots/:botId/computer`**：新增 `desktopAx: DesktopAxView` 字段（`enabled`、`available`、`writeSupported`、`platform`、`whyCode`、`allowedApps`、`focusState`、`activeApp`、`lastYieldedAt`）。
- **新增 `PATCH /api/bots/:botId/computer/desktop-ax`**：更新 `{ enabled?: boolean; allowedApps?: string[] }`；开启前实时探测权限，拒收硬黑名单应用，关闭时立刻释放焦点租约。
- **新增 `GET /api/bots/:botId/computer/desktop-ax/apps`**：返回当前运行中桌面应用清单（含 `blocked` 与 `blockCategory` 标记），供前端勾选授权。

---

## 8. 前端 UI 与安全文档

- **`ComputerPanel.tsx`**：在本机模式紧邻命令行开关处新增「原生桌面无障碍控制」区块：
  - 默认关闭开关（含能力/权限状态说明：macOS 辅助功能引导、Windows 只读提示、Linux 不支持提示）；
  - 白名单管理（输入框手动添加 + 「从运行中应用选择」下拉清单，硬拦截应用灰显加锁不可选 + 芯片删除）；
  - 实时焦点状态徽标（空闲 / 正在操作某应用 / 已因切窗礼让）。
- **`ApprovalChip.tsx`**：无需破坏现有协议，直接渲染 `desktop_ax_guardrail` 审批卡（`canRemember: false`，隐藏记住规则区，不提供不安全内联改写）。
- **`docs/security.md`**：新增简体中文章节详细记录本能力全部安全与隐私边界。

---

## 9. 测试与验收计划

1. **Gateway 单测（`gateway/test/desktop-ax.test.ts`）**：
   - Schema `v29` 迁移与 `getBotDesktopAx` / `setBotDesktopAx`。
   - 硬黑名单全面覆盖（全部主流个人浏览器、密码管理器、终端、系统设置、OpenSuperBot/Electron 自身防自批，按名称与 Bundle ID 双重拦截）。
   - 白名单归一化、上限与黑名单拒收。
   - 高危护栏分类（组合键、回车/删除、高危中英文点击词、带 `submit: true` 输入 vs 安全导航键/普通点击/普通输入）。
   - 切窗礼让机制（操作者切去非目标应用时写操作立即礼让不执行且不泄露敏感应用名；`focus_app` 从 OpenSuperBot 切入白名单成功、从外部应用切入立即礼让；多同事单租约互斥）。
   - 跨平台驱动与安全边界（mock `execFile` 验证参数走 `stdin` JSON、macOS `AXSecureTextField` 密码跳过、Windows 只读拒写、Linux 不可用）。
   - 端到端 HTTP + Agent + 冻结审批复核测试（关闭开关后批准旧审批卡被拒、切窗后批准旧审批卡安全礼让失败、开启后工具暴露且读取标记 `tainted`）。
2. **Web 单测**：
   - `ComputerPanel.test.tsx`：开关启用/禁用、macOS 权限引导、Windows 只读提示、添加/移除白名单、从运行中应用勾选且硬拦截应用禁用、错误提示与焦点礼让徽标。
   - `i18n.test.tsx`：双语文案键 1:1 校验与新增 API helper 测试。
3. **全量验证**：`pnpm typecheck`、`pnpm build`、Gateway + Web 全套定向单测、全分支对抗式安全审查并修复全部问题。
