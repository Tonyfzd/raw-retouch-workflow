# ShibaRAW — AI Photography Workflow

*Your photos. Your style. Your local AI.*

[简体中文](README.md) · **English**

Cull a shoot, develop a selected RAW file, and compare the finished photo with the original edit. The workflow runs locally. You can use the command line, connect an AI assistant over MCP, or hand off a 16-bit TIFF from Lightroom Classic to Photoshop.

**Try the demo with no camera files, Adobe apps, or GPU.** Studio supports English and Simplified Chinese. Built-in grading guidance is in Chinese. This guide includes [English prompts](docs/agents.en.md#prompts) you can paste into your assistant.

## ShibaRAW desktop workspace

**[v2.9.0-rc.1 · Windows x64 Pre-release](https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.0-rc.1)** is now merged to `main` and published as an unsigned release candidate (`Setup`, `Portable`, `SHA256SUMS.txt`, and `update-manifest.json`; macOS hardware validation is deferred, and Windows code signing is pending a certificate).

**[Multi-object local editing (v2.4 Beta – v2.9)](docs/region-editing.md)** adds a full 16-bit per-object workflow (see the [offline annotation demo](docs/prototypes/region-notes.html) and [test cases](docs/test-cases.md)):
- **v2.4 Beta – v2.6**: Up to 12 objects with typed notes (`adjust` / `preserve` / `lock` / `check`), 16-bit compositing with zero-drift locked pixels, click-to-select + brush refinement + low-confidence gates, and per-object AI grading/review with independent accept/reject/redo.
- **v2.6.1**: Authoritative base-image binding and import preflight (hard-blocks mismatched canvases/bindings), revision-token isolation for async results, single-layer draft recovery, and read-only protection for unknown future schemas.
- **v2.7**: Per-region shadow denoising (`chroma` / `DRUNet` / `SCUNet`), texture protection, overlap policies (`priority` / `blend`), `Fit`/`100%`/`200%` zoom, and flat/detail sample QA.
- **v2.8**: Privacy-safe burst templates, 3-column contact sheet (`matched` / `review` / `unmatched`), pilot-3 gate, mismatch isolation, and safe batch rollback.
- **v2.9**: Photoshop 16-bit layered handoff bundle (editable masks + top dual-locked `[LOCKED]` group, verified live in Adobe Photoshop 2026), Lightroom global-only `.xmp` sidecars with optional standalone 16-bit TIFFs (verified via Adobe XMPScript; disposable-catalog GUI import pending manual check), and privacy-safe relocatable delivery archives with SHA-256 verification.

**[v2.1 – v2.4 · Reference matching & personal taste](docs/studio.en.md#compare-and-learn-v24-preview)** adds **Compare & learn** after a manual edit, reference match or **Auto retouch**, with genre-aware A/B preferences (0–100% strength), RGB shadow/highlight guards, and XMP sidecar preflight. Use **My Style** on the next photo in the same genre. Processing defaults to offline; Codex vision and Antigravity vision or statistics require local CLIs and confirmation for each run.

**[Desktop foundation & offline updates (v2.0+)](desktop/README.md)** bundles the local Studio, subject detection, and denoising runtimes on Windows, with session-scoped CPU execution for DRUNet/SCUNet, eligible single CPU retry in automatic mode, RAW preview/baseline distinction, and offline update manifest verification.

[Edit FINE JPEGs](docs/studio.en.md#editing-fine-jpegs) · Cull, grade, apply genre-aware denoising and export separate photos without matching RAW files.

**v1.1.0** · [AI subject protection and adaptive sharpening](docs/studio.en.md#ai-subject-protection-and-adaptive-sharpening) now supports mask previews, up to 24 ordered add or erase strokes, undo and further edits. After `npm ci`, optionally run `npm run setup:subject` and restart Studio. Manual protection and sharpening work without a model. Sharpening defaults to off. Protected areas also retain baseline noise, so inspect edges at 100% before delivery.

**v1.0.0** · In the [denoise lab](docs/studio.en.md#local-protection-and-photoshop-returns), choose a detail to preserve and create a feathered version. On Windows, bring a 16-bit Photoshop TIFF back into Studio for grading. Both actions keep the current delivery choice. [RAW measurements](docs/raw.en.md#high-resolution-raw-measurements) cover 46, 61 and 102 MP files.

Install Node.js 22.12 or later and run the following from the repository root.

```sh
npm ci
npm run studio -- --open
```

Open the [studio guide](docs/studio.en.md) for the controls. Try the synthetic set, rank similar frames, compare denoising variants, grade a frame and verify a JPEG delivery. The local server binds to `127.0.0.1:4317`. It includes three local filters and optional Z Process integration. The preview classifier makes suggestions and leaves the final choice to you.

**v0.9 · [Multi-size delivery, camera brand frames and optional watermarks](docs/studio.en.md#professional-delivery)** — Export missing picks first. Select original size or long-edge limits of 3840, 2048 and 1080 px in any combination. Preview a blurred backdrop, rounded corners, auto-matched icons for 20 camera brands (with generic fallback and free icon/model editing), and optional local PNG/SVG signature watermarks. Share batches use numbered files, strip source metadata and verify SHA-256. Framing, camera text and watermarks all default to off.

**v0.8 · [Recover a RAW frame](docs/studio.en.md#recover-one-raw-frame)** — If a RAW previews successfully but pixel decoding fails, open **Job Queue → Recover**. Convert a separate copy or supply a matching DNG. Compare both views before resuming valid tasks for that frame. Other photos can continue.

[Subject skills and MCP setup](docs/studio.en.md#subject-review-and-mcp) · [Multi-camera RAW support](docs/raw.en.md)

**v1.2 preview** · The [Denoise Lab](docs/studio.en.md) adds Stars & Milky Way, Architecture, Birds & wildlife and Macro & insects. Open a denoised candidate, choose Light, Balanced or Strong and apply it to the full frame or a mask. Adaptive processing defaults to off. Changing genres preserves images and delivery choices.

The [color editor](docs/studio.en.md#调色工作室--color-editor) offers fourteen starting looks, automatic light adjustments and eight color bands. Start from a baseline or denoised image, save a local recipe, generate a separate 16-bit sRGB TIFF and choose a version for JPEG delivery.

## Quick start

Install Node.js 22.12 or later and npm. In a terminal, run the following commands. On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

```sh
git clone https://github.com/Tonyfzd/raw-retouch-workflow.git
cd raw-retouch-workflow
npm ci
npm test
npm run demo
```

Open the folder printed by the last command. Each run creates a new `work/demo-…` directory.

| Open | What to try |
| --- | --- |
| `sheet/index.html` | Mark a frame for editing and export the selection as JSON. |
| `compare/index.html` | Drag the divider over the synthetic test pattern. Compare the original with the smoothing layer before Photoshop blending. |
| `compare/report.json` | Check the sample coordinates, mean brightness and local peak counts. |
| `job/` | Inspect the source TIFF, smoothing layer and transparent edge mask. |

## Work on a photo

Run commands from the repository root. Replace sample input paths with your own. **Choose a fresh output directory for every run**, including retries after a failed decode.

### 1. Select frames

Put one camera folder under `work/photos/raw/`. Choose one of these commands depending on your source files.

```sh
node cli.js raw-sheet work/photos/raw work/sheet-01
node cli.js cull work/photos/previews work/sheet-02
```

The first command scans RAW files and writes a manifest of previews and skipped files. The second uses existing JPEG or PNG previews. Open the generated `index.html` and click a thumbnail to inspect it. Save your selections before refreshing.

| On screen | Meaning |
| --- | --- |
| 待定 · 要修 · 跳过 | Undecided · Edit · Skip |
| 导出选单 | Download `selection.json` |
| 局部 · 整图 · 标记样区 | Detail · Full frame · Show sample box |
| 左 · 旧版 / 对比 / 右 · 新版 | Before · Split view · After |

### 2. Develop one selected frame

For Lightroom edits, create a virtual copy and a snapshot. Export a flattened, correctly oriented **16-bit RGB TIFF with an embedded sRGB profile**. See the [Studio guide](docs/studio.en.md).

For a local conversion without Adobe software, try a supported RAW file with LibRaw.

```sh
node cli.js develop work/photos/raw/frame.ARW work/dev-01
node cli.js prepare work/dev-01/frame.tif work/layers-01
```

An embedded preview can work even when sensor decoding fails. Check [camera compatibility and tested samples](docs/raw.en.md) if a file fails. To use your Lightroom export, pass its TIFF path to `prepare` instead.

### 3. Finish in Photoshop on Windows

The optional script requires desktop Photoshop with COM and JSX support. Run it in PowerShell.

```powershell
.\photoshop\finish.ps1 -Job work/layers-01 -Mix 58 -Edges 29
```

The script creates `natural.psd` and `natural.jpg` in the job folder. Use `-Lift` if the midtones need more light. For optional GPU denoising, configure `RETOUCH_MODEL` or open [Studio](docs/studio.en.md#denoise-lab).

### 4. Check the result

Use images with the same crop, orientation and pixel dimensions. The last two arguments give the top-left corner of a 100 × 100 pixel patch, measured from the upper left. Leave a three-pixel margin on all sides.

```sh
node cli.js compare work/previous/frame.jpg work/layers-01/natural.jpg work/review-01 300 250
```

Open `work/review-01/index.html`. Check the full image, a flat shadow and a fine edge at comparable brightness. A darker export can reduce the peak count while losing detail.

## Use an AI assistant

### One-click deployment prompt (paste into your local AI agent)

Paste the prompt below into **Antigravity, Codex, Claude Code, Cursor, VS Code / Copilot, Gemini CLI, or OpenCode** to clone, install dependencies, configure local MCP, and run verification automatically:

```text
Please deploy and verify ShibaRAW (https://github.com/Tonyfzd/raw-retouch-workflow.git) locally for me:
1. Check Node.js (>= 22.12.0 required) and npm first. If the current directory is not this repository, clone it and enter the repository root (on Windows PowerShell, use `npm.cmd` if `npm.ps1` is blocked).
2. Run `npm ci` to install locked dependencies.
3. Match your current client (`antigravity`, `codex`, `claude`, `cursor`, `vscode`, `gemini`, or `opencode`) and run `npm run setup -- <client> --install` to configure the local MCP server. If a config file already exists, do not overwrite it—run `npm run setup -- <client>` and show me how to merge the snippet safely.
4. Run `npm run doctor` and `npm test` to verify the local stdio MCP server and core pipeline, then report the actual results and installed config paths.
5. Do not access my private photos or expose local ports externally. Ask me whether to launch ShibaRAW Studio (`npm run studio -- --open`) or optionally install local AI models (`npm run setup:subject` for AI subject masks, `npm run setup:denoise:gpu` for open-source ONNX denoising).
```

Run `npm run setup` to generate local configuration snippets manually. For project installation, prompts, and MCP tool arguments, see the [Agent & MCP guide](docs/agents.en.md).

- [Client setup, MCP tools & English prompts](docs/agents.en.md)
- [Fourteen grading recipes and eight troubleshooting checks](docs/grading.en.md)

## Optional Z Process integration

Install and launch the [Z Process Community workstation](https://github.com/ryugen1221/z-process-community#use) to try one **16-bit sRGB TIFF** between Lightroom or LibRaw development and Photoshop. The original workflow remains available. ShibaInuEZIO wrote the three recipes. The upstream project supplies the workstation and models.

```sh
node cli.js zprocess-check guided
node cli.js zprocess work/export/frame.tif work/zp-01 guided
```

Choose `guided` for gentle smoothing, `scunet` for AI denoising or `overcast` for a modest lift in flat light. Check the filename, actual processing region and warnings in `work/zp-01/zprocess.json`. After denoising, start with Mix at 0 in Photoshop.

[Setup, MCP arguments and prompt](docs/agents.en.md#z-process-integration) · [Three recipes](workflows/zprocess) · [Upstream local API](https://github.com/ryugen1221/z-process-community/blob/main/API.md)

## Local files and privacy

- The `v2.9.0-rc.1` Windows x64 pre-release packages are unsigned (`NotSigned`) and may trigger a SmartScreen warning; verify `SHA256SUMS.txt` before running. macOS hardware acceptance and publisher signing are tracked separately.
- Keep job files under the Git-ignored `work/` directory. Keep each offline HTML page with its companion files. Check exported images for location, author and camera metadata before sharing. The local MCP server processes files on your computer. Review your assistant's file permissions and cloud settings separately.
