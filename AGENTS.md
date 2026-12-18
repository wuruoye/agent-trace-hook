# agent-trace-hook

> **已迁入 TokenBar 为唯一真源**：请直接在 `~/Documents/github/TokenBar/Plugins/agent-trace-hook` 维护源码；TokenBar（macOS 与 Windows）内置分发并在设置页自动托管安装。本目录仅作历史归档 / 独立仓库镜像留存，不再直接修改功能代码。

Zero-dependency cross-platform Coding Agent lifecycle hook plugin for per-turn model switches, cache hit rate, TTFT/TPS, TokenBar-equivalent cost, and per-account weekly quota ratio.

- Entry points: `plugin.json` / `hooks.json` (Antigravity plugin), `bin/hook.mjs` (unified hook dispatcher), `bin/cli.mjs` (`install` / `uninstall` / `doctor` / `test`).
- Core logic lives in `src/core/` (`pricing.mjs`, `antigravity_quota.mjs`, `format.mjs`, `runtime.mjs`) and platform adapters in `src/adapters/`.
- Runtime state, SQLite caches, account calibration ledger, and logs MUST remain inside the OS local non-synced application data directory (`getStateDir()`), never inside the repository directory.
- Keep zero external runtime dependencies (Node.js built-ins only, `>= 22.13.0`).
- Verification: run `node ./bin/cli.mjs test` and `node ./bin/cli.mjs doctor`.
