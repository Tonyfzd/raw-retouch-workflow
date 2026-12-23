# ShibaRAW Desktop Shell (v2.0)

Standalone desktop wrapper for **ShibaRAW — AI Photography Workflow**.

## Principles
- **Zero-CLI Launch**: Boots the local `127.0.0.1` Studio server in-process on an ephemeral port and tears it down cleanly on exit.
- **Hardened Loopback Isolation**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, navigation locked strictly to the local Studio origin.
- **Offline-First Verifiable Updates**: Never auto-downloads binaries in the background. Updates and offline rollback bundles are verified against exact SHA-256 digests (`desktop/updater.js`).
- **Isolated Packaging**: Kept in `desktop/` so root CLI/MCP/CI installations remain lightweight and never download Electron binaries unless explicitly requested.

## Quick Start (No Electron Download Required)
From the repository root, launch ShibaRAW in standalone borderless desktop window mode using your system Chrome/Edge/Safari shell:

```bash
npm run desktop
# Or create a one-click desktop shortcut (.cmd on Windows / .command on macOS):
node scripts/launch-desktop.js --shortcut
```

## Full Electron Desktop Build (Windows `.exe` / macOS `.dmg`)
```bash
npm --prefix desktop install
npm --prefix desktop start

# Build Windows NSIS installer + portable executable:
npm --prefix desktop run build:win

# Build macOS Apple Silicon + Intel .dmg:
npm --prefix desktop run build:mac
```
