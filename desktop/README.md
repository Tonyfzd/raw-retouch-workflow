# ShibaRAW Desktop Shell (v2.0)

Standalone desktop wrapper for **ShibaRAW — AI Photography Workflow**.

## Principles
- **Zero-CLI Launch**: Boots a single local `127.0.0.1` Studio server in-process on an ephemeral port, reuses it across macOS window reactivations, and tears it down cleanly on exit (`close()` + `closeAllConnections()`).
- **Hardened Loopback Isolation**: `preload.cjs` (CommonJS under `"type": "module"`), `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, with `will-navigate`, `will-redirect`, `will-attach-webview`, and `setWindowOpenHandler` locked strictly to the local Studio origin.
- **Writable User-Data Storage**: In packaged builds, Studio state lives in `userData/studio` and downloaded ONNX models live in `userData/models` via `SHIBA_MODELS_DIR` (never writing inside read-only installation bundles).
- **Offline-First Verifiable Updates**: Never auto-downloads binaries in the background. Offline installers, `SHA256SUMS.txt`, `update-manifest.json`, and rollback snapshots enforce exact SHA-256 checksums, symlink rejection, and downgrade protection (`desktop/updater.js`).
- **Isolated Packaging**: Kept in `desktop/` with unpacked `sharp` native addons (`asarUnpack`) and root `package.json` bundled in `extraResources` so root CLI/MCP/CI installations remain lightweight and never download Electron binaries unless explicitly requested.

## Quick Start (No Electron Download Required)
From the repository root, launch ShibaRAW in standalone borderless desktop window mode using your system Chrome/Edge/Safari shell:

```bash
npm run desktop
# Or create a one-click desktop shortcut (.cmd on Windows / .command on macOS / .sh on Linux):
node scripts/launch-desktop.js --shortcut
```

## Full Electron Desktop Build (Windows `.exe` / macOS `.dmg`)
```bash
npm --prefix desktop install
npm --prefix desktop start

# Build Windows NSIS installer + portable executable:
npm --prefix desktop run build:win

# Build macOS Apple Silicon + Intel .dmg & .zip:
npm --prefix desktop run build:mac
```
