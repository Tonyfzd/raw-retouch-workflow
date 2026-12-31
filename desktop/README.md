# ShibaRAW Desktop

Windows x64 builds target a per-user NSIS installer and a portable executable. Both include Electron, Sharp and the ONNX runtimes. Choose **Models & Environment** to download individual model weights and verify their SHA-256 digests. The portable app also stores state in the user profile. Windows Authenticode signing is optional. macOS distribution requires separate acceptance.

Windows x64 提供安装版和便携版。两者均自带运行环境，可从「模型与环境」按需下载模型并校验。便携版也会把工作状态保存在用户配置目录。Windows 发布者签名可选，macOS 分发仍需单独验收。

## Windows CPU mode and diagnostics / Windows CPU 模式与诊断

In **Models & Runtime**, choose **Use CPU this session** if GPU inference keeps failing. This requires the native ONNX runtime and affects subsequent DRUNet and SCUNet base denoise jobs across projects. Running tasks, subject protection and grading are unaffected. CPU runs can be much slower. Choose **Restore automatic selection** or restart to return to the default. The queue distinguishes manual CPU selection from automatic recovery.

如果显卡推理反复中断，请在「模型与环境」中选择「本次仅用 CPU」。该选项需要原生 ONNX 运行库，对所有项目接下来启动的 DRUNet 和 SCUNet 基础降噪任务生效。已经在运行的任务、主体保护和调色保持原样。CPU 处理可能明显变慢。点击「恢复自动选择」或重启即可恢复默认设置。队列分别标明手动选择和自动重试。

From a Windows source checkout with dependencies and weights installed, compare both providers on a synthetic image. The probe requires no private photos or downloads. A missing runtime, provider mismatch, crash or timeout fails the check. Each invocation accepts 1–10 runs.

Windows 源码环境安装依赖与模型后，可用合成图对比两种后端。诊断过程无需私人照片，也不会下载模型。缺少运行库、后端不符合预期、异常退出或超时均视为未通过。每次支持 1–10 轮。

```sh
node scripts/probe-onnx.js --runtime electron --engine scunet_onnx --runs 3
node scripts/probe-onnx.js --runtime electron --engine scunet_onnx --runs 3 --cpu
```

## Automatic recovery / 自动恢复

If subject detection cannot separate foreground and background, Denoise Lab keeps the current selection and creates no mask. Choose manual regions or light full-frame detail preservation on the denoised version. The full-frame option creates a separate version without an AI mask. Review it before selecting it for export.

主体分离不可靠时，降噪实验室会保留原来的选片，不生成蒙版。可在当前降噪版上手动圈选，或选择轻度保留全图细节。全图处理会另建版本，不使用 AI 蒙版。对比满意后再选为交付版本。

On Windows, if an isolated DRUNet or SCUNet process crashes during its first DirectML inference before returning a result or writing any files, the queue can retry once with the same model on the CPU. This may take much longer for full-size images. Later jobs return to the normal provider order. The underlying native crash is still under investigation.

在 Windows 上，若 DRUNet 或 SCUNet 独立进程在首次 DirectML 推理阶段异常退出，尚未返回结果且没有写出文件，队列可以用同一模型在 CPU 上重试一次。高像素照片可能耗时明显增加。下一项任务恢复正常的硬件选择顺序。原生进程异常的原因仍待定位。

## Verify a desktop update

RC1 adds the `rc` manifest channel. Beta 2 and earlier builds do not recognize it. For the first upgrade, verify the installer against a trusted copy of `SHA256SUMS.txt` before running it manually. RC1 can verify older Beta packages locally. The release workflow rejects unknown prerelease channels and checks the Windows publisher status for all channels.

RC1 引入 `rc` 清单通道。Beta 2 及更早版本无法识别该通道，首次升级请先对照可信的 `SHA256SUMS.txt` 校验安装包，再手动安装。RC1 可以离线校验旧版 Beta 安装包。发布流程会拒绝未知的预发布通道，并在所有通道核对 Windows 发布者签名状态。

Open **Models & Runtime → Verify offline package**. Keep the original installer and its trusted `update-manifest.json` together. Select the installer. ShibaRAW checks the filename, platform, architecture, byte count and SHA-256 locally. The checkbox allows one older-version check if the manifest supports rollback. Verification does not install anything. Back up your project data and models, close the app and run the installer manually. A checksum alone cannot establish publisher identity.

打开 **模型与环境 → 校验离线安装包**。安装包与可信的 `update-manifest.json` 必须来自同一版本并放在同一目录。保留文件原名，选择安装包后核对系统、架构、大小与 SHA-256。要校验旧版本，请勾选仅本次允许回滚，清单也必须支持回滚。校验不会自动执行安装程序。先备份项目和模型，退出应用后手动安装。校验和无法证明发布者身份。

## Release checks

- Desktop build scripts compile the Studio SVG into Windows ICO and macOS ICNS assets.
- Windows builds can use the repository secrets `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`. The release workflow checks the application, NSIS installer and portable executable with Authenticode. All three must be validly signed, or all three must be unsigned with neither signing secret set. Partial or invalid signatures block a release. Disclose unsigned builds on both the project homepage and release page.
- 从 v2.9.0 起，Windows 正式版与预发布版遵循同一规则。主程序、安装版和便携版签名均有效时可继续。仅在两项签名配置均为空且三者均为 NotSigned 时允许未签名发布，须在首页及发布页披露。签名部分缺失、无效或配置签名后仍未签名均须停止。
- macOS CI builds the host architecture and checks the packaged service both before and after mounting the DMG read-only. The release job checks both disk images for bundle identity, architecture and version. Only the matching architecture runs inference-library loading checks. Desktop interaction, signing and notarization require separate acceptance.

### Windows release checks for all channels

- Manually verify NSIS installer and portable build against `SHA256SUMS.txt` and `update-manifest.json`, then install and launch locally.
- With synthetic input only, run full U2NetP + DRUNet DirectML + SCUNet DirectML export and close normally across five consecutive runs (manual or scripted). Optionally set `SHIBARAW_EXIT_DIAG=1` to log `quit:0`, `still-alive:+5s`, and active resources.
- Each run exits on its own without forced termination, leaves no lingering process, and allows NSIS uninstall without manual intervention. Do not publish if any check fails.

- 手动对照 `SHA256SUMS.txt` 与 `update-manifest.json` 校验安装版和便携版，并在本地验证安装与启动。
- 仅用合成图完成 U2NetP + DRUNet DirectML + SCUNet DirectML 导出后正常关闭，连续五轮手动或脚本复测。可选用 `SHIBARAW_EXIT_DIAG=1` 记录退出阶段与活动资源。
- 每轮自主退出、无残留进程，无需强制结束即可完成 NSIS 卸载。任一项失败不得发布。

## GitHub artifact attestations / GitHub 构建证明

v2.9.1 pins the desktop native ONNX runtime to 1.30.0 for Windows multi-model exit testing. Web inference stays on 1.31.1. The packaged smoke test checks that each backend loads its matching common library. DirectML first-run failures can still occur. Inspect retry diagnostics separately from GPU completions.

桌面版 v2.9.1 将原生 ONNX 运行库锁定到 1.30.0，Web 端仍使用 1.31.1。打包测试分别核对两个后端及其公共库的实际加载版本。DirectML 首块推理仍可能异常，验收时单独记录 CPU 恢复和 GPU 完成次数。

The desktop workflow signs the installers, checksums and update manifest together on GitHub-hosted runners. A separate job checks the artifacts from the same run and issues SLSA build provenance on main or v2 tags. It cannot publish a release. Before publishing, verify the workflow, source ref, commit and SHA-256 for every file, then check the uploaded assets against those same digests. Use the tag for a tag build or `refs/heads/main` for a manual build.

桌面构建完成后，独立任务会为安装包、校验文件和更新清单生成 GitHub 构建证明。请从可信的发布说明确认构建提交和引用，再用 GitHub CLI 逐个验证。以下示例用于 v2.9.1 标签的 Windows x64 安装包，在下载目录运行。其他版本请使用对应的引用。

```powershell
$repo = 'Tonyfzd/raw-retouch-workflow'
$commit = Read-Host 'Expected full build commit SHA'
if ($commit -notmatch '^[0-9a-f]{40}$') { throw 'Invalid commit' }
$files = @(Get-ChildItem -File -Filter 'ShibaRAW-*.exe')
if ($files.Count -ne 2) { throw 'Expected Setup and Portable' }
$files += Get-Item -ErrorAction Stop SHA256SUMS.txt, update-manifest.json
foreach ($file in $files) {
  gh attestation verify $file.FullName -R $repo --deny-self-hosted-runners --signer-workflow "$repo/.github/workflows/release-desktop.yml" --source-ref refs/tags/v2.9.1 --source-digest $commit
  if ($LASTEXITCODE -ne 0) { throw "Verification failed for $file" }
}
```

### Existing Windows v2.9.0-rc.1 downloads / 旧版下载

The locally built RC1 files use a separate release-integrity statement. It checks the original four SHA-256 digests and the manifest, without claiming the binaries were built by Actions. To verify one of these files, run the following in its download directory.

本机生成的 RC1 仅有单独的完整性核验流程，核对固定的四份摘要及更新清单。下例验证安装版，可替换为同一预发布版的便携包或清单文件。

```powershell
$repo = 'Tonyfzd/raw-retouch-workflow'
gh attestation verify .\ShibaRAW-Setup-2.9.0-rc.1-x64.exe -R $repo --deny-self-hosted-runners --signer-workflow "$repo/.github/workflows/verify-rc1.yml" --source-ref refs/heads/main --predicate-type "https://github.com/$repo/attestations/release-integrity/v1"
```

[GitHub attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations) do not replace Windows Authenticode, Apple code signing, notarization or the release checks above. GitHub 证明用于核验构建来源。Windows 发布者签名按上方规则检查，实机验收始终必需。

## Preparing offline updates / 准备离线更新

From the repository root, set `TARGET_PLATFORM` to `win32` or `darwin`, set `RELEASE_VERSION` to the built version and run `node scripts/prepare-desktop-release.js`. If set, `RELEASE_CHANNEL` must match the version. The command checks filenames in `work/dist-desktop` before writing SHA256SUMS.txt and update-manifest.json. Windows requires Setup and Portable x64 executables. macOS requires a DMG and ZIP for both arm64 and x64. Keep other versions and platforms in separate directories. Verify publisher signatures separately.

在仓库根目录设置环境变量 `TARGET_PLATFORM`（`win32` 或 `darwin`）和 `RELEASE_VERSION`（实际构建版本），执行 `node scripts/prepare-desktop-release.js`。如设置了 `RELEASE_CHANNEL`，它必须与版本对应。命令先核对 `work/dist-desktop` 中的文件名，再写出校验值和更新清单。Windows 需要 x64 安装版与便携版，macOS 需要 arm64 和 x64 各一套 DMG 与 ZIP。不同平台和版本请分目录存放。发布者签名需要单独验证。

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
