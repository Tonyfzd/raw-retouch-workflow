<h1 align="center">
  <img src="docs/assets/shibaraw.svg" width="100%" alt="ShibaRAW — AI Photography Workflow. Your photos. Your style. Your local AI.">
</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
   ·  <a href="docs/studio.en.md">Studio</a>
   ·  <a href="docs/agents.en.md">Agents</a>
   ·  <a href="docs/cli.en.md">CLI</a>
</p>

<p align="center">
  <strong>Cull, denoise, grade and export RAW and JPEG photos on your computer.</strong><br>
  Select subjects, give each one its own instructions, then preview, accept or undo each edit.
</p>

<p align="center">
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/ShibaRAW-Setup-2.9.1-x64.exe"><img src="docs/assets/setup.svg" width="164" alt="Download the Windows x64 installer"></a>
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/ShibaRAW-Portable-2.9.1-x64.exe"><img src="docs/assets/portable.svg" width="164" alt="Download Windows x64 portable"></a>
</p>

<p align="center">
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.1">v2.9.1</a> · Windows x64 stable · No Windows Authenticode signature · <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/SHA256SUMS.txt">SHA-256 checksums</a>
</p>

## One photo, three instructions

![ShibaRAW Color Studio with three selections on an illustrated lake scene. The boat, both tree lines and the sun each have their own notes.](docs/assets/studio-en.png)

Open **Color Studio → Local Regions** to give different parts of a photo their own instructions. The screenshot shows the actual workspace with a synthetic illustration.

| Subject | Try this instruction | How to apply it |
| --- | --- | --- |
| **① Rowboat** | Lift the shadows but keep the paddle sharp. | Add an adjustment and a detail-preservation note to the same object. |
| **② Tree line** | Soften the contrast on both shores. | Combine two separate selections into one object. |
| **③ Sun** | Keep the outline and brightness unchanged. | Select the highlight separately and lock it. |

[Multi-object editing guide](docs/region-editing.md) (Chinese) · [Download the offline annotation demo](https://github.com/Tonyfzd/raw-retouch-workflow/raw/refs/heads/main/docs/prototypes/region-notes.html) (open locally to try selections and export JSON)

## Get started

**Windows** users can choose Setup or Portable above. Verify the GitHub build provenance and SHA-256 as described on the [release page](https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.1). Windows may show an unknown publisher warning. Open the built-in demo to explore Studio without camera files, Adobe apps or a dedicated GPU.

**From source**, install Node.js 22.12 or newer, npm and Git. If PowerShell blocks `npm.ps1`, use `npm.cmd`.

```sh
git clone https://github.com/Tonyfzd/raw-retouch-workflow.git
cd raw-retouch-workflow
npm ci
npm run studio -- --open
```

Studio listens on `127.0.0.1:4317` by default. It keeps your originals and saves edits as separate versions. Before using an external AI assistant, check which images and text it will receive and review its file permissions.

## Find your next step

| Task | Guides |
| --- | --- |
| Pick the sharpest frames from a burst | [Smart Culling](docs/studio.en.md#smart-culling) · [RAW compatibility](docs/raw.en.md) · [FINE JPEGs](docs/studio.en.md#editing-fine-jpegs) |
| Reduce shadow noise and check fine edges | [Denoise Lab](docs/studio.en.md#denoise-lab) · [Inspect a 100% crop](docs/cli.en.md#4-check-the-result) |
| Match a reference and learn your preferences | [Color Studio](docs/studio.en.md#color-studio) · [14 grading recipes](docs/grading.en.md) |
| Reuse local edits across a burst | [Try three frames and review the matches](docs/region-editing.md#burst-transfer) (Chinese) |
| Continue in Lightroom Classic or Photoshop | [16-bit TIFF and layers](docs/cli.en.md#work-on-a-photo) · [Photoshop returns](docs/studio.en.md#local-protection-and-photoshop-returns) |
| Deliver multiple sizes with optional borders | [Batch delivery and privacy](docs/studio.en.md#professional-delivery) |

## Connect local tools

- **AI assistants** — [Copy the setup prompt](docs/cli.en.md#use-an-ai-assistant) for Codex, Antigravity, Claude Code, Cursor, VS Code, Gemini CLI or OpenCode. [MCP tools and prompts](docs/agents.en.md)
- **Denoising** — Start with the built-in filters, install DRUNet or SCUNet on demand, or follow the [integration guide](docs/agents.en.md#z-process-integration) for [Z Process Community](https://github.com/ryugen1221/z-process-community#use).

---

[Desktop builds](desktop/README.md) · [Test cases](docs/test-cases.md) · [Roadmap](docs/roadmap.md) · [Report an issue](https://github.com/Tonyfzd/raw-retouch-workflow/issues) · [MIT license](LICENSE)
