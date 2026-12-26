# ShibaRAW Desktop (v2.0.0-beta.1)

Windows x64 beta builds are available as a per-user NSIS installer and a portable executable. Both include Electron, Sharp and the ONNX runtimes. Choose **Models & Environment** to download individual model weights and verify their SHA-256 digests. The portable app also stores state in the user profile. Code signing and macOS acceptance are pending.

Windows x64 测试版提供安装版和便携版。两者均自带运行环境，可从「模型与环境」按需下载模型并校验。便携版也会把工作状态保存在用户配置目录。当前构建未签名，macOS 仍待验收。

## Principles
- **Zero-CLI Launch**: Boots a single local `127.0.0.1` Studio server in-process on an ephemeral port, reuses it across macOS window reactivations, and tears it down cleanly on exit (`close()` + `closeAllConnections()`).
- **Hardened Loopback Isolation**: `preload.cjs` (CommonJS under `"type": "module"`), `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, with `will-navigate`, `will-redirect`, `will-attach-webview`, and `setWindowOpenHandler` locked strictly to the local Studio origin.
- **Writable User-Data Storage**: In packaged builds, Studio state lives in `userData/studio` and downloaded ONNX models live in `userData/models` via `SHIBA_MODELS_DIR` (never writing inside read-only installation bundles).
- **Offline-First Verifiable Updates**: Never auto-downloads binaries in the background. Offline installers, `SHA256SUMS.txt`, `update-manifest.json`, and rollback snapshots enforce exact SHA-256 checksums, symlink rejection, and downgrade protection (`desktop/updater.js`).
- **Isolated packaging** keeps the main process, Studio and production dependencies together in `resources/app`. The desktop lockfile pins Electron and native libraries separately from CLI dependencies. The Windows package check boots Studio with the bundled runtime before distribution.

## Quick Start (No Electron Download Required)
From the repository root, launch ShibaRAW in standalone borderless desktop window mode using your system Chrome/Edge/Safari shell:

```bash
npm run desktop
# Or create a one-click desktop shortcut (.cmd on Windows / .command on macOS / .sh on Linux):
node scripts/launch-desktop.js --shortcut
```

## Full Electron Desktop Build (Windows `.exe` / macOS `.dmg`)
```bash
npm --prefix desktop ci
npm --prefix desktop start

# Build Windows NSIS installer + portable executable:
npm --prefix desktop run build:win

# Build macOS Apple Silicon + Intel .dmg & .zip:
npm --prefix desktop run build:mac
```
