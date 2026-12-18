# ShibaRAW guide

[简体中文](studio.md) · **English** · [Home](../README.en.md)

## Start a local project

Run these commands from the checkout with Node.js 22.12 or later. Use `npm.cmd` if Windows PowerShell blocks npm scripts.

```sh
npm ci
npm run studio -- --open
```

Open `http://127.0.0.1:4317`. Use **试用合成示例** for six synthetic pairs, or **新建项目** to copy selected photos locally (up to 1 GiB per file). Keep the tab open until the import finishes. The studio accepts JPEG, PNG, WebP, TIFF and [registered RAW formats](raw.en.md).

For a large shoot, stop the server and run `npm run studio -- --source "E:\PhotoJobs" --open`. Choose **直接读取** in the new project dialog. This references regular files directly in the specified folder. Keep the sources in place. Jobs check file size and modification time. Preserve separate backups.

The local server stores state and derivatives under the Git-ignored `work/studio/` and keeps a rolling `studio.json.bak` backup on every atomic save. Use the top project menu to switch, rename or safely delete a project under `work/studio/<id>`. Deletion removes imported copies, previews, versions and delivery batches. External originals are preserved. Save any deliveries you need elsewhere first. Toggle **EN / 中文** in the top bar for live bilingual UI without reloading. Closing the browser leaves queued tasks running. Stop the server with Ctrl+C before backing up that folder. Keep the port private to your trusted local machine.

## Smart Culling

A small logistic classifier trains on deterministic synthetic sharp and blurred edges at startup. It estimates sharpness in prominent preview tiles, considers grayscale clipping, and emits up to four normalized focus hotspots. Low-texture frames may remain unscored. The inspector displays EXIF shooting metadata (focal length, aperture, shutter speed, ISO) from RAW or JPEG/TIFF files with gentle hints for high ISO or slow shutter speeds, and lets you toggle **Focus Boxes** to verify what the model inspected. Burst grouping combines a 5-minute capture window with low-resolution luminance fingerprints. These estimates cannot verify focus placement, eyes or artistic intent. Noise, background contrast and preview sharpening can affect scores.

Click a frame, use Space to enlarge it and the arrow keys to navigate. P marks **Pick**, X marks **Skip**, U restores **Hold** and 0–5 sets stars. Inside a burst group, **Keep Best** marks the top-ranked frame as Pick and marks the rest as Skip without deleting originals. Marks and ratings persist locally. Legacy selection JSON carries marks by filename stem. Duplicate stems block that interchange. Skipping leaves the source intact.

## Denoise Lab

Try a single frame with **Compare This Frame** or generate versions for the Pick selection. Every engine starts from the same 16-bit base. Existing versions are reused. RAW development uses full sensor data through LibRaw. To preserve Lightroom edits, supply a flat upright 16-bit sRGB TIFF. Converting JPEG to a 16-bit working file cannot recover lost data.

Built-in cross-platform engines include **Local Smooth** (edge-aware local smoothing), **Edge Refine** (16-bit Node/Sharp composite matching the Photoshop mix + masked high-pass stack), and **Median 3×3**. Optional engines include [Z Process](zprocess.en.md) Guided and SCUNet and [waifu2x](agents.en.md) configured through `RETOUCH_MODEL`. Refresh engine status in the sidebar after launching the workstation.

Drag the divider, switch between Fit and 100%, 200% or 400%, or Shift-click the Fit view to set the zoom center and recompute live 100 × 100 custom patch QA metrics via `/qa` (click **Auto Patch** to restore automatic regions). **Blind Mode** hides candidate labels. **Use & Mark Pick** selects the version for delivery.

Measurements use 100 × 100 patches. Readouts include mean brightness, [bright peaks](editing.en.md), luminance noise (median absolute Laplacian), and chroma noise (Cb/Cr Laplacian). The edge retention ratio compares strong gradients. Inspect brightness shifts above 3 levels, edge ratios outside 80–120%, or rising chroma noise. Texture can affect estimates; check actual pixels before judging smoothing or halos.

## 调色工作室 · Color editor

1. Choose a frame and open **调色工作室**, or select a variant in the denoise lab and click **继续调色**. The **底图** menu switches between the baseline and available denoised images.
2. Pick one of ten thumbnails based on the [grading guide](grading.en.md). Each look replaces the current global settings. Undo restores the previous settings. Local masking and Photoshop instructions in the guide remain separate.
3. **光线** controls exposure in 0.01 EV steps, contrast, highlights, shadows, whites and blacks. **自动明暗** estimates exposure, highlights and shadows from the base preview. **色彩** controls warmth, tint, vibrance, saturation and monochrome blending. **分色饱和度** adjusts red, orange, yellow, green, cyan, blue, purple and magenta. Click a numeric value to reset that control.
4. Drag the **前后对比** divider. RGB histograms and clipping percentages use the graded preview. **曝光警告** shows pixels with a clipped high channel in red and pure black pixels in blue. Overlays stay out of exports.
5. **生成全尺寸版本** queues a separate 16-bit sRGB TIFF. For RAW files, the first run develops the full sensor data through LibRaw. The result may differ from an embedded preview. Color adjustments operate on developed RGB. Clipped channels cannot be recovered. Import an existing rendered TIFF to preserve Lightroom edits.
6. Download the TIFF or click **选用此版并标记要修** and export from Delivery. Reload the base and parameters from **已生成版本**. Use the denoise lab to inspect a rendered version at 100%. Resetting controls leaves rendered files intact.

The browser keeps drafts per frame and up to 40 edits of undo history during a session. **Copy** and **Paste** transfer values between frames. Use **Match Reference** to pick a local JPEG/PNG/WebP reference photo: ShibaRAW analyzes luminance quantiles, warmth/tint bias, saturation and 8 hue bands in memory and applies a conservative, highlight-guarded starting point to the draft (fully editable and undoable, never uploaded). Use **Style Profiles** (**Save Profile**) to store reusable personal looks and preferred denoiser bases locally in `work/studio/profiles.json` (with rolling `.bak` backup). **Export Recipe** saves portable `ShibaRAW-recipe.json` (v2), **Export .xmp** creates a Lightroom Classic / Camera Raw preset, and **Import Recipe / .xmp** reads v1/v2 JSON or `.xmp` presets via the UI or CLI. Run `node cli.js xmp-export look.json look.xmp` or `node cli.js xmp-import look.xmp new.json`. Only supported global controls and per-color saturation transfer. The monochrome mix becomes a switch at 50%. Masks, curves and camera profiles do not transfer. Rendering can vary across engines. Applying a profile keeps the current base if the preferred denoised version is unavailable.

**同步到要修** asks for confirmation before generating candidates for the Edit selection only. Each frame keeps its chosen baseline or denoiser. For a previously graded image, processing starts from its underlying base. Identical versions are reused. Check each result before changing its delivery choice. The batch manifest includes the chosen grade and base.

## Job Queue

Projects share a serial queue. **Pause All** pauses after the current job; **Resume All** resumes. Failed jobs remain isolated and can be re-queued individually or via **Retry All Failed**, while finished history can be tidied with **Clear Finished**. Some temporary file errors trigger one retry. On restart, interrupted jobs are flagged and the queue pauses for review. Inspect existing output, then retry and resume. Each attempt gets a fresh directory. Recover a failed base before its dependent jobs.

## 成片交付 · Delivery

Only Edit photos count. The default is the baseline unless you choose a variant. **补齐导出** fills missing or outdated full-size sRGB JPEGs. **校验并汇总到新文件夹** copies the current selection to a fresh folder and verifies each SHA-256 digest. A successful batch includes a manifest with filenames, versions, dimensions and hashes. Check disk space before bulk processing. Previous batches stay separate.

The web application leaves Lightroom catalogs untouched and does not launch Photoshop. Use the [Adobe workflow](editing.en.md) for layered output or catalog import.
