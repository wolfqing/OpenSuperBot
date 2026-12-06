# Phase 17 实施计划：显式 Opt-in 原生桌面无障碍控制与切窗自动礼让焦点

- **对应规格**：[2026-11-29-native-desktop-accessibility-design.md](../specs/2026-11-29-native-desktop-accessibility-design.md)（已批准）
- **分支 / 工作树**：`feat/native-desktop-accessibility`（`.superpowers/worktree-phase17-desktop-ax`）
- **数据库 Schema**：`v28 → v29`

---

## 一、前后端统一契约（Gateway 与 Web 严格对齐）

### 1. `ComputerInfo.desktopAx`（扩展 `GET /api/bots/:botId/computer`）
```ts
export type DesktopAxWhyCode =
  | 'platform_unsupported'
  | 'mac_accessibility_permission_required'
  | 'windows_read_only'
  | 'container_mode'

export type DesktopAxBlockCategory =
  | 'personal_browser'
  | 'password_manager'
  | 'terminal_or_system'
  | 'self_app'

export type DesktopAxView = {
  enabled: boolean
  available: boolean
  writeSupported: boolean
  platform: string
  whyCode: DesktopAxWhyCode | null
  allowedApps: string[]
  focusState: 'idle' | 'active' | 'yielded'
  activeApp: string | null
  lastYieldedAt: number | null
}

export type DesktopAxRunningApp = {
  name: string
  bundleId: string | null
  blocked: boolean
  blockCategory: DesktopAxBlockCategory | null
  frontmost: boolean
}
```

### 2. 新增路由
- **`PATCH /api/bots/:botId/computer/desktop-ax`**
  - 请求体：`{ enabled?: boolean; allowedApps?: string[] }`
  - 响应 `200`：`{ ok: true, desktopAx: DesktopAxView }`
  - 错误码：`409 desktop_ax_local_only`、`409 mac_accessibility_permission_required`、`409 platform_unsupported`、`400 desktop_ax_app_blocked`（`params: { app, category }`）、`400 invalid_desktop_ax`
- **`GET /api/bots/:botId/computer/desktop-ax/apps`**
  - 响应 `200`：`{ apps: DesktopAxRunningApp[] }`

---

## 二、两路并行任务归属（文件完全正交）

### Task 1（Stream A）：Gateway 引擎、Schema `v29`、Agent 工具、冻结审批执行与 API
**归属文件**：
- 修改：`gateway/src/db.ts`（`v29` 迁移 + `BotRow` 字段 + `getBotDesktopAx`/`setBotDesktopAx`）
- 新建：`gateway/src/desktop-ax.ts`（硬黑名单、白名单归一化、跨平台零编译驱动 [macOS JXA / Windows UIA 只读 / Linux 降级]、`DesktopFocusManager` 切窗礼让与全局单租约、`evaluateDesktopAxGuardrail` 冻结审批分类、格式化文案与结果脱敏）
- 修改：`gateway/src/approval-edit.ts`（显式拒绝编辑 `desktop_ax_guardrail` 冻结载荷）
- 修改：`gateway/src/diagnostics.ts`（`CONTENT_BEARING_TOOLS` 增加 `desktop_type`、`desktop_inspect_app`）
- 修改：`gateway/src/prompts.ts`（当启用桌面无障碍时补充简明工具使用与切窗礼让提示）
- 修改：`gateway/src/agent.ts`（按同事条件注入 6 个 `desktop_*` 工具、执行路由、`desktop_inspect_app` 污点传播、`desktop_ax_guardrail` 冻结审批挂起）
- 修改：`gateway/src/hub.ts`（新增 `desktop_ax_status` 事件类型）
- 修改：`gateway/src/server.ts`（集成 `DesktopAxRuntime`、`GET /api/bots/:botId/computer` 附带 `desktopAx`、`PATCH /api/bots/:botId/computer/desktop-ax`、`GET /api/bots/:botId/computer/desktop-ax/apps`、`settleApproval` 执行 `desktop_ax_guardrail` 四重实时复核）
- 新建：`gateway/test/desktop-ax.test.ts`（全面单元、安全、礼让与 HTTP/Agent/冻结审批端到端测试）
- 按需同步任何硬编码旧 `SCHEMA_VERSION` 值的网关测试（先 `git grep SCHEMA_VERSION gateway/test/` 核对）。

### Task 2（Stream B）：Web `ComputerPanel` 控制面、API/类型、双语 i18n、样式与安全文档
**归属文件**：
- 修改：`web/src/types.ts`（新增 `DesktopAxWhyCode`、`DesktopAxBlockCategory`、`DesktopAxView`、`DesktopAxRunningApp` 并扩展 `ComputerInfo.desktopAx?`）
- 修改：`web/src/api.ts`（新增 `updateComputerDesktopAx`、`fetchDesktopAxApps`）
- 修改：`web/src/components/ComputerPanel.tsx`（本机模式新增「原生桌面无障碍控制」区块：开关、权限引导、白名单增删、从运行中应用勾选且硬拦截项加锁灰置、实时焦点/礼让状态显示）
- 修改：`web/src/App.tsx`（透传 `onDesktopAx` 与 `onListDesktopAxApps` 到 `ComputerPanel`，处理 `desktop_ax_status` 事件刷新面板）
- 修改：`web/src/index.css`（新增 `.panel-desktop-ax*` 紧凑主题适配样式）
- 修改：`web/src/i18n/en.ts`、`web/src/i18n/zh-CN.ts`（1:1 双语文案，含错误码映射）
- 修改：`web/src/i18n/describe.ts`（补充 `desktop_ax_app_blocked`、`mac_accessibility_permission_required`、`platform_unsupported`、`desktop_ax_local_only` 错误人话）
- 修改：`web/src/components/ComputerPanel.test.tsx`、`web/src/i18n/i18n.test.tsx`
- 修改：`docs/security.md`（新增简体中文 Phase 17 原生桌面无障碍控制与切窗礼让安全边界说明）

---

## 三、全量验证、对抗审查与推送（Task 3）
1. 主控运行 `pnpm typecheck`、`pnpm build` 与 Gateway + Web 定向单测。
2. 派发 `research` 子代理对 `origin/main..HEAD` 做全分支对抗式安全、黑名单绕过、脚本注入、TOCTOU 焦点竞态、审批复核与前端测试审查。
3. 修复全部审查问题并补充回归测试，复跑完整验证。
4. 更新 `linger_learning_report.md` 标记 Phase 17 完成，推送至 `origin/main`，清理工作树与临时分支。
