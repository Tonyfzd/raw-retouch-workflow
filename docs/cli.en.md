# ShibaRAW CLI and Adobe workflows

[Project home](../README.en.md) · [简体中文](cli.md) · [Studio guide](studio.en.md)

[Quick start](#quick-start) · [Edit a photo](#work-on-a-photo) · [AI assistant setup](#use-an-ai-assistant) · [Z Process](#optional-z-process-integration)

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

For Lightroom edits, create a virtual copy and a snapshot. Export a flattened, correctly oriented **16-bit RGB TIFF with an embedded sRGB profile**. See the [Studio guide](studio.en.md).

For a local conversion without Adobe software, try a supported RAW file with LibRaw.

```sh
node cli.js develop work/photos/raw/frame.ARW work/dev-01
node cli.js prepare work/dev-01/frame.tif work/layers-01
```

An embedded preview can work even when sensor decoding fails. Check [camera compatibility and tested samples](raw.en.md) if a file fails. To use your Lightroom export, pass its TIFF path to `prepare` instead.

### 3. Finish in Photoshop on Windows

The optional script requires desktop Photoshop with COM and JSX support. Run it in PowerShell.

```powershell
.\photoshop\finish.ps1 -Job work/layers-01 -Mix 58 -Edges 29
```

The script creates `natural.psd` and `natural.jpg` in the job folder. Use `-Lift` if the midtones need more light. For optional GPU denoising, configure `RETOUCH_MODEL` or open [Studio](studio.en.md#denoise-lab).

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

Run `npm run setup` to generate local configuration snippets manually. For project installation, prompts, and MCP tool arguments, see the [Agent & MCP guide](agents.en.md).

- [Client setup, MCP tools & English prompts](agents.en.md)
- [Fourteen grading recipes and eight troubleshooting checks](grading.en.md)

## Optional Z Process integration

Install and launch the [Z Process Community workstation](https://github.com/ryugen1221/z-process-community#use) to try one **16-bit sRGB TIFF** between Lightroom or LibRaw development and Photoshop. The original workflow remains available. ShibaInuEZIO wrote the three recipes. The upstream project supplies the workstation and models.

```sh
node cli.js zprocess-check guided
node cli.js zprocess work/export/frame.tif work/zp-01 guided
```

Choose `guided` for gentle smoothing, `scunet` for AI denoising or `overcast` for a modest lift in flat light. Check the filename, actual processing region and warnings in `work/zp-01/zprocess.json`. After denoising, start with Mix at 0 in Photoshop.

[Setup, MCP arguments and prompt](agents.en.md#z-process-integration) · [Three recipes](../workflows/zprocess) · [Upstream local API](https://github.com/ryugen1221/z-process-community/blob/main/API.md)

## Local files and privacy

- The Windows x64 pre-release package may trigger a SmartScreen prompt on first launch; verify `SHA256SUMS.txt` from the release page before running.
- Keep job files under the Git-ignored `work/` directory. Keep each offline HTML page with its companion files. Check exported images for location, author and camera metadata before sharing. The local MCP server processes files on your computer. Review your assistant's file permissions and cloud settings separately.
