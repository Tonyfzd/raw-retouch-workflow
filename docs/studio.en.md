# RAW Studio guide

[简体中文](studio.md) · **English** · [Home](../README.en.md)

## Start a local project

Run these commands from the checkout with Node.js 22.12 or later. Use `npm.cmd` if Windows PowerShell blocks npm scripts.

```sh
npm ci
npm run studio -- --open
```

Open `http://127.0.0.1:4317`. Use **试用合成示例** for six synthetic pairs, or **新建项目** to copy selected photos locally (up to 1 GiB per file). Keep the tab open until the import finishes. The studio accepts JPEG, PNG, WebP, TIFF and [registered RAW formats](raw.en.md).

For a large shoot, stop the server and run `npm run studio -- --source "E:\PhotoJobs" --open`. Choose **直接读取** in the new project dialog. This references regular files directly in the specified folder. Keep the sources in place. Jobs check file size and modification time. Preserve separate backups.

The local server stores state and derivatives under the Git-ignored `work/studio/`. Closing the browser leaves queued tasks running. Stop the server with Ctrl+C before backing up that folder. Keep the port private to your trusted local machine.

## 智能选片 · Culling

A small logistic classifier trains on deterministic synthetic sharp and blurred edges at startup. It estimates sharpness in prominent preview tiles. The ranking also considers grayscale clipping. Low-texture frames may remain unscored. Similarity groups use low-resolution luminance fingerprints of nearby frames. These estimates cannot verify focus placement, eyes or artistic intent. Noise, background contrast and preview sharpening can affect scores.

Click a frame, use Space to enlarge it and the arrow keys to navigate. P marks **要修** (Edit), X marks **跳过** (Skip), U restores **待定** (Undecided) and 0–5 sets stars. Marks and ratings persist locally. Legacy selection JSON carries marks by filename stem. Duplicate stems block that interchange. Skipping leaves the source intact.

## 降噪实验室 · Denoise lab

Try a single frame with **生成单张对比** or generate versions for the Edit selection. Every engine starts from the same base. Existing versions are reused. RAW development uses full sensor data through LibRaw. To preserve Lightroom edits, supply a flat upright 16-bit sRGB TIFF. Converting JPEG to a 16-bit working file cannot recover lost data.

Choose **局部平滑** (edge-aware local smoothing) or **中值滤波** (3 × 3 median). Optional engines include [Z Process](zprocess.en.md) Guided and SCUNet and [waifu2x](agents.en.md) configured through RETOUCH_MODEL. Refresh engine status in the sidebar after launching the workstation.

Drag the divider, switch between fit and 100%, 200% or 400%, or Shift-click the full view to set the zoom center. **盲选模式** hides candidate labels. **选用并标记要修** selects the version for delivery.

Measurements use fixed 100 × 100 patches. Shadow readouts include mean brightness, [bright peaks](editing.en.md) and a noise estimate from the median absolute Laplacian. The detail ratio compares strong gradients. Inspect differences in brightness above 3 levels or edge ratios outside 80–120%. Texture can affect the estimates. Check actual pixels before judging smoothing or halos.

## 任务队列 · Queue

Projects share a serial queue. **暂停全部项目** pauses after the current job. **继续全部项目** resumes. Failed jobs remain isolated. Some temporary file errors trigger one retry. On restart, interrupted jobs are flagged and the queue pauses for review. Inspect existing output, then use **重试** and resume. Each attempt gets a fresh directory. Recover a failed base before its dependent jobs.

## 成片交付 · Delivery

Only Edit photos count. The default is the baseline unless you choose a variant. **补齐导出** fills missing or outdated full-size sRGB JPEGs. **校验并汇总到新文件夹** copies the current selection to a fresh folder and verifies each SHA-256 digest. A successful batch includes a manifest with filenames, versions, dimensions and hashes. Check disk space before bulk processing. Previous batches stay separate.

The web application leaves Lightroom catalogs untouched and does not launch Photoshop. Use the [Adobe workflow](editing.en.md) for layered output or catalog import.
