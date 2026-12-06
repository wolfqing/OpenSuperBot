# Contributing to OpenSuperBot

- **Custody first:** local-only execution, zero telemetry SDKs or hosted relays (`pnpm check` enforces).
- **Security boundaries need tests:** test auth, channels, sandboxes, approvals, and IPC boundaries (`gateway/test/`).
- **Bilingual UI (`en` + `zh-CN`):** key parity, `{placeholder}` parity, and terminology enforced by `web/src/i18n/i18n.test.tsx`, `web/src/i18n/glossary.test.ts`, and `web/src/i18n/GLOSSARY.md`.
- **One concern per PR.** Verify before opening: `pnpm check && pnpm typecheck && pnpm test && pnpm build`.
