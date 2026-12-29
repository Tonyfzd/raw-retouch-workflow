# ShibaRAW guide

[简体中文](studio.md) · **English** · [Home](../README.en.md)

## Editing FINE JPEGs

Photo details start on the scan preview. Once a full-size baseline exists, switch between **Scan** and **Baseline** in the details panel or the enlarged view. This leaves your delivery choice unchanged. Focus boxes are calculated on the scan and appear only there. Use the 100% view in Denoise Lab to inspect detail.

Import a full-size JPG or JPEG into a new project without a matching RAW. The detail panel shows JPEG and, when a supported Nikon camera tag is present, FINE, NORMAL or BASIC. Missing tags do not limit editing. Embedded RAW previews are for culling only.

Grade the base directly to retain the camera look. For grainy shadows, generate a local candidate in Denoise Lab and try Light adaptive denoising with sharpening off. Compare at 100% before selecting a delivery version. Studio applies EXIF orientation at full resolution and works on separate 16-bit sRGB copies until JPEG export. A higher working bit depth cannot recover clipped highlights or lost texture.

## Genre-aware adaptive denoising (v1.2 preview)

1. Choose a genre in the Denoise Lab, then render and open a denoised candidate. Switching genres changes review guidance without rewriting existing images or delivery choices.
2. Adaptive denoise starts off. Light keeps more baseline grain, Balanced favors lines and Strong relies more on the denoised candidate. Strong may lose subtle detail. Start with sharpening off.
3. With no strokes, choose **Adaptive full frame** for a star field or building. Alternatively, use manual regions or the optional AI subject mask. Areas outside the mask keep the denoised image. White indicates where blending is allowed. The actual blend varies by pixel. Each candidate records its genre and level.
4. At 100%, check faint stars, window grids, feather strands or wing veins. Stars with neighboring bright pixels get extra weight. A single exposure cannot reliably distinguish a single-pixel star from a hot pixel. Check adjacent frames.

The CPU blends existing pixels using local edges, ridges and isolated peaks in a 3 × 3 neighborhood. Full-frame and manual modes require no model. The four new genre thresholds are experimental and need checking against your own photos.

## AI subject protection and adaptive sharpening

1. Run `npm ci` in the project root. For automatic detection, run `npm run setup:subject` and restart Studio. Setup downloads a pinned ONNX Runtime Web release and the [compact U²-Net weights from rembg](https://github.com/danielgatis/rembg/releases/tag/v0.0.0). Inference runs locally on the CPU. No photo upload or API key is required.
2. In the lab, render and open a denoised version. Choose an optional sharpening level (off by default), then **Detect and protect subject**. Open the new candidate and choose **View mask**. White retains the baseline, black uses the selected denoised version and gray feathers the transition. Sharpening targets reliable edges in protected regions.
3. [U²-Net](https://github.com/xuebinqin/U-2-Net) can miss small subjects or groups and include busy backgrounds. Open the AI candidate and choose **Refine mask (+/-)** to keep previous strokes. Choose **+ Add region** or **− Erase background**, set a radius and click the image. Use up to 24 strokes with **Undo stroke** and **Clear regions**. Choose **AI subject + edits** to apply them in order.
4. Check contours, lettering and shadow noise at 100%. Preserving detail also restores baseline noise. An unreliable detection fails the job and keeps the current delivery choice. Each protection pass creates a candidate. Recipes exclude the mask and per-image sharpening.

The model lives at `work/models/u2netp.onnx`. For offline setup copy it and `subject/node_modules/` from a working installation on the same platform. Each inference verifies SHA-256. Move a damaged model aside before rerunning setup. Setup never overwrites a mismatched file.

## Local protection and Photoshop returns

1. Open a rendered denoise candidate in the lab. Zoom in when Z Process reports full-image processing. Check subject detail visually even when the engine confirms protection.
2. Manual protection works without the model. Choose **+ Add region**, set a radius from 5% to 50% of the short edge and click details in the full image. Radius changes affect subsequent strokes only. Use **− Erase background** to remove unwanted areas, then **Apply manual regions only**. The inner 75% of each radius applies fully and the outer quarter feathers smoothly. Protected areas retain baseline noise. Compare at 100%.
3. On Windows, enable Photoshop as described below. Each successful handoff keeps a layered PSD and a JPEG, then adds a candidate from a matching full-size, 16-bit RGB TIFF with an embedded sRGB profile. Select an earlier return to open its PSD folder. For the standalone PowerShell script, add `-ReturnTiff` to request the TIFF.
4. Continue grading either candidate and select it for delivery when ready. Recipes and profiles carry the grade. Manual regions and Photoshop pixels stay in the project. Cache cleanup keeps the selected version's dependencies and successful Photoshop return folders.

## Start a local project

Run these commands from the checkout with Node.js 22.12 or later. Use `npm.cmd` if Windows PowerShell blocks npm scripts.

```sh
npm ci
npm run studio -- --open
```

Open `http://127.0.0.1:4317`. Use **Try Synthetic Demo** for six synthetic pairs, or **+ New Project** to copy selected photos locally (up to 1 GiB per file). Keep the tab open until the import finishes. The studio accepts JPEG, PNG, WebP, TIFF and [registered RAW formats](raw.en.md).

For a large shoot, stop the server and run `npm run studio -- --source "E:\PhotoJobs" --open`. Choose **Read Directly** in the new project dialog. This references regular files directly in the specified folder. Keep the sources in place. Jobs check file size and modification time. Preserve separate backups.

The local server stores state and derivatives under the Git-ignored `work/studio/` and keeps a rolling `studio.json.bak` backup on every atomic save. Use the top project menu to switch, rename, edit project metadata (**client, shoot date, tags, archive status, notes**), search/filter across projects by keyword, status, tag, or camera model, review total/reclaimable disk usage, export SHA-256 verified cold-backup manifests (`archive-manifest.json`), or safely delete a project under `work/studio/<id>` (external originals are preserved; save needed deliveries first). The Smart Culling toolbar also offers **Auto Pipeline** (built-in/custom batch workflow presets with anomaly flags, preserving explicit picks) and **Match Cameras** (highlight-safe multi-camera exposure & white-balance alignment against a chosen anchor frame). Toggle **EN / 中文** in the top bar for live bilingual UI without reloading. Closing the browser leaves queued tasks running. Stop the server with Ctrl+C before backing up that folder. Keep the port private to your trusted local machine.

## Smart Culling

A small logistic classifier trains on deterministic synthetic sharp and blurred edges at startup. It estimates sharpness in prominent preview tiles, considers grayscale clipping, and emits up to four normalized focus hotspots. Low-texture frames may remain unscored. The inspector displays EXIF shooting metadata (focal length, aperture, shutter speed, ISO) from RAW or JPEG/TIFF files with gentle hints for high ISO or slow shutter speeds, and lets you toggle **Focus Boxes** to verify what the model inspected. Burst grouping combines a 5-minute capture window with low-resolution luminance fingerprints. These estimates cannot verify focus placement, eyes or artistic intent. Noise, background contrast and preview sharpening can affect scores.

Click a frame, use Space to enlarge it and the arrow keys to navigate. P marks **Pick**, X marks **Skip**, U restores **Hold** and 0–5 sets stars. Inside a burst group, **Keep Best** marks the top-ranked frame as Pick and marks the rest as Skip without deleting originals. Marks and ratings persist locally. Legacy selection JSON carries marks by filename stem. Duplicate stems block that interchange. Skipping leaves the source intact.

## Denoise Lab

Try a single frame with **Compare This Frame** or generate versions for the Pick selection. Every engine starts from the same 16-bit base. Existing versions are reused. RAW development uses full sensor data through LibRaw. To preserve Lightroom edits, supply a flat upright 16-bit sRGB TIFF. Converting JPEG to a 16-bit working file cannot recover lost data.

Built-in zero-download cross-platform engines include **Local Smooth** (edge-aware local smoothing), **Edge Refine** (16-bit Node/Sharp composite matching the Photoshop mix + masked high-pass stack), **Chroma Guided (YCbCr)** (He et al. guided filtering targeting high-ISO color blotches while preserving fine luminance edges — fast on any CPU/low-compute machine), and **Median 3×3**. Optional open-source ONNX AI engines include **DRUNet AI (OSS)** (MIT `cszn/KAIR`, noise-level adaptive `σ`, overrideable via `RETOUCH_DRUNET_SIGMA`) and **SCUNet AI (Local)** (`SCUNet-PSNR`, standalone without Z Process). Run `npm run setup:denoise:gpu` (or append `-- scunet` / `-- all`) to install the prebuilt native runtime (DirectML GPU on Windows, CoreML on macOS, multi-threaded CPU on Linux) and SHA-256-verified weights. Without the native runtime, single-threaded WASM automatically blocks frames above 2 MP so low-compute hosts do not stall; use **Chroma Guided (YCbCr)** or optional [Z Process](agents.en.md#z-process-integration) Guided / SCUNet instead. [waifu2x](agents.en.md) is configured through `RETOUCH_MODEL`. Refresh engine status in the sidebar after launching the workstation.

Drag the divider, switch between Fit and 100%, 200% or 400%, or toggle **Quad Grid** in the toolbar to compare 2–4 versions side by side (each pane can pick any generated candidate; Blind Mode hides names and pickers). When zoomed, drag inside any pane to pan all views together and refresh full-res crops and live QA; Shift-click any Fit view to set the zoom center and recompute live 100 × 100 custom patch QA metrics via `/qa` (click **Auto Patch** to restore automatic regions). Baseline badges beside the frame dimensions show 16-bit camera color calibration and DNG/LibRaw bridge status. **Blind Mode** hides candidate labels. **Use & Mark Pick** selects the version for delivery.

Measurements use 100 × 100 patches. Readouts include mean brightness, bright peaks (local 8-neighbor maxima at least 5 levels above a ~3 px ring mean, or ≥12 for strong peaks), luminance noise (median absolute Laplacian), and chroma noise (Cb/Cr Laplacian). The edge retention ratio compares strong gradients. Under General, inspect brightness shifts above 3 levels, edge ratios outside 80–120%, or rising chroma noise. Texture can affect estimates; check actual pixels before judging smoothing or halos.

## Color Studio

1. Choose a frame and open **Color Studio**, or select a variant in the Denoise Lab and click **Grade This**. The **Base** menu switches between the baseline and available denoised images. When the frame already has a local AI subject mask from the Denoise Lab, a **Grade Scope** selector (**Full Frame / Subject Only / Background Only**) appears for live preview and 16-bit masked blending.
2. Pick one of fourteen scene thumbnails based on the [grading guide](grading.en.md), or click a **Master Inspiration** chip (Leiter Rain Amber, Fan Ho Chiaroscuro, Kodachrome Classic, Cinema Teal & Amber, Night Emerald Gold, Silver High-Contrast B&W) to explore classic tonal signatures without overwriting the base.
3. Five control tabs share identical math between browser preview and 16-bit rendering:
   - **Light**: exposure in 0.01 EV steps, contrast, highlights, shadows, whites and blacks, plus **Auto Light** and one-click **My Style** (blending locally learned personal habits with highlight-safe exposure).
   - **Curve**: live 4-zone parametric tone curve graph (Highlights, Lights, Darks, Shadows) plus **Matte Fade**.
   - **Color**: warmth, tint, vibrance, saturation, monochrome mix, and **Split Toning** (Shadow/Highlight Hue & Tint plus Split Balance).
   - **HSL**: full 8-band **Hue**, **Saturation**, and **Luminance** across Red through Magenta.
   - **Crop**: non-destructive aspect presets (Original, 3:2, 16:9, 4:5, 1:1, 4:3, 2:3), `-15.0°..+15.0°` horizon straighten with automatic zero-black-corner inscribed cropping, zoom, pan, and live rule-of-thirds overlay. Click any numeric readout to reset that control.
4. Drag the **Before / After** divider. RGB histograms and clipping percentages use the graded preview. **Clipping** marks clipped high channels in red and pure black pixels in blue. Overlays stay out of exports.
5. **Render Full-Res 16-bit** queues a separate 16-bit sRGB TIFF (applying optional masked blending and non-destructive straighten/crop). Color adjustments operate on developed RGB; clipped channels cannot be recovered. Import an existing rendered TIFF to preserve Lightroom edits.
6. Download the TIFF or click **Use Grade & Mark Pick** and export from Delivery. Reload the base, mask scope, and parameters from **Saved Versions**. Use the Denoise Lab to inspect a rendered version at 100%. Resetting controls leaves rendered files intact.

The browser keeps drafts per frame and up to 40 edits of undo history during a session. **Copy** and **Paste** transfer values between frames. Under **Master Inspirations**, use **Import reference** (then **Replace reference**, up to 32 MiB) to pick any local JPEG/PNG/WebP photograph or film still: ShibaRAW extracts its tonal curve, matte fade, shadow/highlight split-toning, full 8-band HSL (H/S/L), and 3-zone color palette swatches in memory — then lets you drag the live **Strength (10%–100%)** slider and toggle the **Skin Guard** without re-uploading (fully undoable, never uploaded). Local **Personal Aesthetic Learning** (`/taste`) aggregates weighted-median habits per genre from your saved `profiles.json` and confirmed graded picks (ignoring single-frame crops and never exposing filenames or paths) for one-click **My Style** starting grades. Use **Style Profiles** (**Save Profile**) to store reusable looks locally in `work/studio/profiles.json`, or click **Batch Import .xmp** to import up to 50 Lightroom `.xmp` presets at once with SHA-256 deduplication and provenance tracking. **Export Recipe** saves portable `ShibaRAW-recipe.json` (v2), **Export .xmp** creates a Lightroom Classic / Camera Raw preset, and **Import Recipe / .xmp** reads v1/v2 JSON or `.xmp` presets via UI or CLI (`node cli.js xmp-export` / `xmp-import`). XMP transfers global controls, 4-zone `Parametric*` curves, `ToneCurvePV2012` matte fade, `SplitToning*`, and full 24-channel HSL (`HueAdjustment*`, `SaturationAdjustment*`, `LuminanceAdjustment*`). ShibaRAW stores crop, straightening, precise monochrome blend and fade in extension fields for reimport. Lightroom uses the mapped global controls. Other editors may strip these extensions when saving. Masks and camera profiles are omitted, so local adjustments become global. Rendering can vary across engines. Applying a profile keeps the current base if the preferred denoised version is unavailable.

**Sync to Picks** asks for confirmation before generating candidates for the Edit selection only. Each frame keeps its chosen baseline or denoiser. For a previously graded image, processing starts from its underlying base. Identical versions are reused. Subject and background sync requires a matching mask version on each frame. Studio reports how many frames it skipped because masks were missing, different or misaligned with a cropped base. Check each result before changing its delivery choice. The batch manifest includes the chosen grade and base.

Cropped and straightened versions show their own patch measurements. Brightness difference and edge retention stay blank. These panes fit the full image instead of joining linked zoom. Photoshop returns must match the dimensions sent to Photoshop.

Early test builds could introduce color errors or black corners when straightening. Reload those settings, render a new full-size version, inspect it and select it for delivery. Existing files and deliveries stay unchanged.

## Recover one RAW frame

1. Open **Job Queue → Recover** when a non-DNG file previews successfully but full pixel decoding fails (`RAW_DECODE`, such as Nikon `NEF HE` / `NEF HE*` when no converter is installed). When a default-location Adobe DNG Converter or user-configured native LibRaw 0.22+ (`RETOUCH_LIBRAW`) is present, Studio automatically bridges unsupported non-DNG RAWs through an isolated read-only copy with full SHA-256 and same-frame verification (disable with `RETOUCH_AUTO_BRIDGE=0`) and calibrates 16-bit tone and color against the frame's camera preview. Retry older jobs once to obtain a failure code. For an unreadable file, a timeout, changed input or insufficient storage, check the source and disk first or use Lightroom.
2. Convert a separate copy using an existing [Adobe DNG Converter](https://community.adobe.com/havfw69955/attachments/havfw69955/camera-raw/23452/1/DNG%20Converter%20Command%20Line.pdf#page=1) installation with `-c`, or select a full-size lossless DNG of the same frame (512 MiB maximum). Studio detects the default Windows and macOS locations. Automatic conversion was tested on Windows. Manual linking is available on other platforms. Studio does not install software, convert in bulk or apply sidecar edits.
3. Studio checks the DNG container, camera, capture second, aspect ratio and RAW dimensions (2% tolerance), plus exposure and focal length when available on both files. Missing camera or time blocks linking. These checks cannot establish the compression history of a supplied file. **Burst frames may share a timestamp.** Verify markings, people and movement against the camera preview. The right image previews the full decode. Large brightness or color shifts trigger a warning. Check shadows and detail at 100% before delivery.
4. Confirm the frame. Studio verifies SHA-256 for the input, adjacent matching XMP files, candidate DNG, TIFF and preview before resuming valid dependent jobs. Cancelled, skipped or stale requests stay inactive. A paused queue needs a manual resume. Close the dialog to review later or discard the association. Allow disk space for recovery files, including failed or discarded attempts retained inside the local project.

Studio counts native and recovered baselines separately. The inventory records the recovery method. MCP can read `blocked` and `recovery` but cannot submit or approve DNGs. The RAW benchmark still measures native decoding. On Windows eight of nine sample combinations decoded natively. A Nikon Z f frame recovered at 6064 × 4040. All nine source hashes matched. Results apply only to these samples.

## Professional Delivery

1. Review the picks and chosen versions under Delivery and export missing frames. The original packing workflow keeps source names and version history for your own archive. For sharing, create a separate batch under **Professional Delivery**.
2. Choose any combination of original dimensions, 3840, 2048 (default) and 1080 px. Each limit applies to the long edge of the final canvas including any frame. Small photos are never enlarged. Two limits above the source dimensions produce two original-size files in separate folders.
3. Enable the blurred backdrop and rounded corners to fit the foreground photo inside the canvas. Optionally print the camera, focal length, aperture, shutter and ISO: Studio automatically matches icons for 20 common camera/phone brands (falling back to a generic camera icon when unrecognized) and lets you freely override the brand icon or edit the model text. Missing fields stay blank.
4. Upload a transparent PNG or SVG to the local library (`work/studio/watermarks/`). SVG scripts and external references are rejected. Uploading leaves the current selection unchanged. To apply a watermark, enable **Overlay signature watermark**, select an asset and adjust its position, size and opacity. Removing the active asset disables the overlay. All imprint options default to off. The first ready photo previews the layout. Delivery renders from the chosen high-quality versions.
5. Click **Deliver Batch** and follow progress in the queue. Each photo keeps its anonymous number across all sizes. Publication requires matching picks and versions, file counts, dimensions, sRGB, privacy and SHA-256 checks. If picks or versions change, export missing photos and start a fresh batch.

Studio records the SHA-256 digest of the selected version at export. If an older project lacks that digest or the file contents change, check the chosen version, export missing frames, review the updated preview and create a new batch. This also applies to replacements with identical dimensions.

Share only the size folders and `manifest.json` from the new batch. It omits source names, watermark filenames, local paths and original EXIF, XMP and IPTC. Existing lettering, people, landmarks and any camera settings or watermark you choose to imprint remain visible. Keep older archives and project state private.

## Job Queue

Projects share a serial queue. **Pause All** pauses after the current job; **Resume All** resumes. Failed jobs remain isolated and can be re-queued individually or via **Retry All Failed**, while finished history can be tidied with **Clear Finished**. Some temporary file errors trigger one retry. On restart, interrupted jobs are flagged and the queue pauses for review. Inspect existing output, then retry and resume. Each attempt gets a fresh directory. Recover a failed base before its dependent jobs.

## Delivery

Only Edit photos count. The default is the baseline unless you choose a variant. **Export Missing** fills missing or outdated full-size sRGB JPEGs. **Verify & Pack Batch** copies the current selection to a fresh folder and verifies each SHA-256 digest. A successful batch includes a manifest with filenames, versions, dimensions and hashes. Check disk space before bulk processing. Previous batches stay separate.

Wait for the project's queue to finish before clearing unused versions. During cleanup, Studio temporarily blocks changes to picks and new jobs for that project. Select or archive versions you need before deleting unused intermediate files.

On Windows or macOS, set `RETOUCH_PHOTOSHOP=1` (macOS auto-detects `/Applications/Adobe Photoshop*.app` or accepts `RETOUCH_PHOTOSHOP_APP`) before launching Studio to send a selected 16-bit version to Photoshop from the denoise lab. When an aligned AI subject mask exists, Studio packages a hidden, non-destructive `05 | Subject Mask (Ref)` layer group and records SHA-256 provenance in `provenance.json`. This is off by default. Restarting with Photoshop disabled prevents queued jobs from launching the application. Enable it again and manually retry to continue. Studio leaves Lightroom catalogs and source folders untouched; use **Lightroom XMP Sync** in Delivery (or read-only MCP `studio_sidecar_plan`) to preview conflicts against existing sidecars and export an isolated, SHA-256-verified `.xmp` sidecar bundle.

## Auto retouch (v2.1 preview)

Select a frame and open the color editor. **Auto retouch** starts from the current adjustments, crop and scope. Check the full-size 16-bit candidate as the scan preview may differ from the developed image. Undo restores the draft. Delivery choices are unchanged.

Editor and reviewer each offer Local, Codex vision, Antigravity vision and Antigravity stats. **Recommended** selects Antigravity vision as editor and Codex as reviewer. **Swap** exchanges roles. Neither button initiates a request. Both vision modes receive a preview or comparison up to 640 pixels plus genre and metrics. Stats mode receives only genre and metrics. Each external run requires confirmation and may consume quota. Reference import is local. Subsequent previews reflect any applied match.

External modes require a signed-in CLI on PATH or trusted absolute paths in `SHIBARAW_CODEX_BIN` and `SHIBARAW_AGY_BIN`. Restart Studio after changes. **Check** verifies CLI options or negotiates ACP image capabilities for Antigravity vision. An unsupported image session fails without falling back to statistics. The MCP bridge is independent.

## Review and rollback (v2.2 preview)

Choose a reviewer and a limit of one to three rounds. The editor proposes a grade once. Each reviewer compares the candidate with the retained preview and suggests the next adjustment. Only the winning parameters go to the full-resolution queue. If nothing improves, the draft is preserved. Open **Review details** to see the decisions.

Both roles default to offline processing. Before review, Studio compares each RGB channel with the initial and retained previews. For new localized highlights or clipping it halves the proposed change up to four times, then keeps the earlier grade if needed. This check uses no external calls. Vision reviewers compare the retained version on the left with the candidate on the right. Scores are specific to each review. Check noise, highlights and detail at full resolution afterwards.

## Compare and learn (v2.4 preview)

1. Grade a photo in whole-image mode, match a reference or run **Auto retouch**. Open **Compare & learn** and choose two versions. The current draft, base image, starting grade and reviewed rounds from the latest run are available. Duplicate looks are merged. Round history lasts for this page session.
2. Choose **Prefer A** or **Prefer B**. The draft, pick status and delivery stay unchanged. Each photo gets one vote. Vote again to replace it or select **Undo vote** to remove it. Skipped photos are excluded.
3. Set **Preference strength** for the same genre in whole-image mode. At 0%, **My Style** ignores votes but can still use saved profiles and selected grades. 50% is standard. 100% prioritizes your choices within per-control limits.
4. Enable **Use these preferences for Auto retouch** to apply this strength every round. The switch defaults to off. Both controls last for the page session per genre. Each round applies the preference once to the underlying proposal, including after a rejected candidate. Batch workflows are unchanged.

**Alpha 2 review** checks RGB shadows as well as highlights against the initial and retained previews. Studio lifts shadows or reduces the adjustment before review and skips candidates that remain unsafe. For eligible candidates it combines the reviewer’s choice, change in preference fit and change in clipping. At maximum strength, preference fit accounts for up to 75% of the combined reviewer and preference weight. Review details show nonzero settings and flag any override. Repeated looks or an empty next adjustment can end a run early. Check full-resolution results separately.

After confirmation, vision reviewers can receive preference strength and directions for basic lighting and color controls. Exact targets, votes, curves and HSL goals stay local. Editors and stats-only reviewers receive no preference hints.

The local catalog records the genre and winning values only for changed light, curve, basic color and HSL controls. Both previews use the current framing and split toning. Studio applies a bounded adjustment toward the median for each control within the genre. Expand the recommendation to see which available look has the closest settings. Ties show no recommendation. Voting history stays local. Authorized vision reviewers can see the adjusted preview.

## Subject review and MCP

The denoise lab remembers a subject per project. It updates guidance for existing versions and custom Shift-click samples without changing images or delivery choices. These are starting points, not calibrated pass criteria. Compare the same region at similar brightness. Texture and deliberate tone changes affect the readings. Missing metrics remain unavailable.

| Skill | ID | Absolute luma shift | Edge ratio | Max chroma increase | Suggested trial |
| --- | --- | ---: | ---: | ---: | --- |
| [Airshow](../.agents/skills/shibaraw-airshow/SKILL.md) | `airshow` | 3 | 90-115% | 1 | `local` |
| [Group portraits](../.agents/skills/shibaraw-portrait/SKILL.md) | `portrait` | 3 | 85-110% | 1 | `local` |
| [Overcast](../.agents/skills/shibaraw-overcast/SKILL.md) | `overcast` | 4 | 82-115% | 1.2 | `local` |
| [High-contrast landscape](../.agents/skills/shibaraw-landscape/SKILL.md) | `landscape` | 3 | 90-118% | 1.2 | `refine` |
| [Night neon](../.agents/skills/shibaraw-night/SKILL.md) | `night` | 2 | 78-112% | 0.8 | `local` |
| [Stars & Milky Way](../.agents/skills/shibaraw-astro/SKILL.md) | `astro` | 2 | 92-110% | 0.7 | `local` |
| [Architecture](../.agents/skills/shibaraw-architecture/SKILL.md) | `architecture` | 3 | 92-108% | 1 | `local` |
| [Birds & wildlife](../.agents/skills/shibaraw-wildlife/SKILL.md) | `wildlife` | 3 | 93-112% | 0.9 | `local` |
| [Macro & insects](../.agents/skills/shibaraw-macro/SKILL.md) | `macro` | 2 | 94-109% | 0.8 | `local` |

Open the repository in a client that recognizes project skills or point the agent to one of the linked instructions. Select the subject in Studio. No color preset is applied automatically.

### Enable local collaboration

Stop any existing Studio process. Run the commands below at the repository root. On macOS or Linux use `export RETOUCH_STUDIO=1` and `npm`. Enable only for trusted clients. This exposes **all Studio project and frame names**, independently of the ordinary file tools' `RETOUCH_ROOT`.

```powershell
$env:RETOUCH_STUDIO = "1"
npm.cmd run setup -- all
npm.cmd run studio:agent -- --open
```

For an existing MCP setup, add `RETOUCH_STUDIO = "1"` to the environment of `raw_retouch` and reload your client. Otherwise merge the generated snippet from `work/clients/`. Ordinary `npm run studio` leaves the bridge off. The loopback server shares a session token with the local installation through `work/studio/agent-session.json`. Keep it private. Do not forward the port. Stop the server to end access.

1. List projects with `studio_projects`. Pass `project` to `studio_selection` for picks. Both support `offset` and `limit` up to 100 rows per page. Optional `mark` values are `edit`, `hold`, `skip` and `all`.
2. With permission, send `project`, `frame`, `engine` and the selection's `revision` as `expectedRevision` to `studio_trial`. Only one picked frame and one of `local`, `refine` or `median` are allowed. Recheck any stale selection. Resume a paused queue from Studio.
3. Request `studio_qa` with `project`, `frame` and a candidate `version` such as `refine`. Omitting the version checks the delivery choice. Wait for `ready` and inspect metrics, warnings and missing values. A trial does not select, export or edit a Lightroom photo.

> Read my picks from the airshow project. Try refine on the first pick only. Review shadow chroma and wing edges under Airshow. Leave delivery unchanged.

### Engines and XMP

Use **Delivery → Lightroom XMP Sync** to review ratings, labels and grading conflicts for picks. When preserving metadata, one unsupported sidecar (for example non-UTF-8, over 256 KiB or containing a DTD) blocks the batch by default. Fix the issue and review again, or skip only unsafe merges. See `skipped` in `sidecar-manifest.json` for omitted photos. If every photo is skipped, no bundle is created. Turning off preservation creates fresh sidecars for the entire batch without existing keywords or edits.

Studio exports to a separate folder and leaves originals, adjacent XMP, embedded JPEG metadata and Lightroom catalogs untouched. Local masks do not transfer. Their grading controls apply globally, so verify the result in the target application.

Studio HTTP clients must call `GET /sidecar-plan?id=…&mark=edit&includeLabel=0&mergeExisting=1&skipUnmergeable=0`, check `blocked` and review conflicts. Pass the resulting `planDigest` and matching options (boolean switches) to the `exportSidecar` operation on `POST /action`. A missing digest, stale review or blocked merge returns HTTP 409 `SIDECAR_STALE`. Review again before submitting. The read-only MCP preview cannot authorize export.

The [adapter registry](../studio/engines.js) handles three local filters, two Z Process recipes and waifu2x. Adapters provide `id`, `provider`, `available` and `run({input,dir,model})`, returning `{file,warnings}` at the original dimensions in 16-bit RGB. Add translations, recipe allowlisting and tests for new adapters. Community files cannot register executables.

A ShibaRAW airshow preset was imported into Lightroom Classic 15.2.1. Look up the UUID again by group and name after import, then read back the settings with `get_develop_preset`. The reverse mapping uses supported fields present in the exported preset. Matching settings do not imply identical rendering.

## Standalone Desktop Mode & Visual Model Manager (v2.0)

- **Zero-CLI Desktop Window**: Run `npm run desktop` (or `node scripts/launch-desktop.js --shortcut` to create a one-click desktop launcher) to open Studio in a borderless desktop window. For full Windows `.exe` / macOS `.dmg` Electron builds, see [desktop/README.md](../desktop/README.md).
- **Native Folder Direct-Read & Global Drag-and-Drop**: Click **Open Local Folder** on the welcome screen or New Project modal (or paste an absolute folder path) to index RAW/JPEG/TIFF folders read-only without copying originals; or drag-and-drop photos anywhere onto the Studio window.
- **Visual Model & Runtime Manager**: Open **Models & Runtime** from the sidebar to inspect hardware acceleration (DirectML / CoreML / CPU / WASM), memory and disk headroom, and download, SHA-256-verify, or safely uninstall local AI models (U²-NetP, DRUNet Color, SCUNet-PSNR) without touching photos. You can also opt in to local completion notifications. Updates follow an **offline-first, SHA-256-verified** policy with offline rollback snapshots (`desktop/updater.js`).
