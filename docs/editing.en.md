# Natural retouching in Lightroom and Photoshop

[简体中文](editing.md) · **English** · [Project home](../README.en.md)

## Select and protect the originals

1. Back up the originals. Separate shoots or cameras into folders and keep preview filenames consistent with the RAW stems.
2. Check framing, focus, motion blur, obstructions and near-duplicates. Before cropping heavily, check the pixels left at delivery size. Leave close calls to the photographer.
3. Match each **要修** (Edit) selection to one RAW file. Reuse existing Lightroom catalog entries and import missing files. Add the selection to a dedicated collection and verify the count and source paths.

## Develop one virtual copy

Create a virtual copy and save a starting snapshot. Check lens corrections and white balance, decide the crop and inspect shadows at 100%. If native RAW Denoise is available, try a low amount on one frame. Wait for completion and inspect hair, lettering and fine lines.

The [overcast example](../agent/recipe.json) used conventional RAW noise reduction followed by TIFF processing. These are settings from one edit. Check existing values and masks before trying them.

| Control group | Example settings | Check |
| --- | --- | --- |
| Light | Exposure +0.43 EV, Shadows +26, Highlights −26 | Sky detail, black point and overall brightness |
| Presence | Texture +3, Clarity +4, Dehaze +5 | Grain and contrast in flat shadows |
| Detail | Luminance noise reduction 27, Sharpening 36, Masking 88 | Smooth areas, fine lines and high-contrast edges |
| Subject mask | Exposure +0.61 EV, Shadows +18, Highlights −13 | Mask coverage, spill and any overlapping masks |

Global and local changes add up. Reduce exposure if highlights clip. Pull back global Shadows if blacks look gray. Reduce smoothing if texture turns waxy. Added texture cannot reliably recover missed focus, motion blur or heat distortion. Save a second snapshot once the frame holds up at full size.

A previous Lightroom Classic 15.2.1 session returned a plugin version error during native denoising. Check the bridge response and exported image before counting a run as successful. If you switch to TIFF processing, record that choice.

## Prepare layers

Export a flat, upright, 16-bit RGB TIFF with an embedded sRGB profile. You can also use the [local RAW developer](raw.en.md). Run one of these commands from the repository root with a fresh output folder.

```sh
node cli.js prepare work/export/frame.tif work/frame-basic
```

For optional model processing, use a trusted waifu2x executable with Vulkan support and the `models-upconv_7_photo` folder beside it.

```sh
node cli.js prepare work/export/frame.tif work/frame-ai C:/Tools/waifu2x/waifu2x-ncnn-vulkan.exe
```

Check the mode in `ready.json`. The `classical` path uses light smoothing. The `photo-model` path runs the model at 2× and resamples to the original dimensions. The script estimates changes from an 8-bit sRGB preview, limits their strength and applies them to the 16-bit data. The output retains the original pixel dimensions.

## Blend in Photoshop

Use Windows PowerShell with desktop Photoshop. Choose the folder you just prepared. For example, run this for the model job if the midtones need lifting.

```powershell
.\photoshop\finish.ps1 -Job work/frame-ai -Mix 58 -Edges 29 -Lift
```

The PSD keeps a base layer, a smoothing layer and a masked High Pass layer. `Mix` and `Edges` set the last two layers' opacity in percent. Omit `-Lift` to leave midtones alone. When enabled, it adds a merged luminosity layer. Hide that layer before changing the underlying blend and rebuild the adjustment afterward.

## Review the result

Use the [comparison command](../README.en.md#4-check-the-result) with matching crops. Inspect the full image, then compare the same patch at actual size. Detail views cover up to 900 × 620 pixels. If the browser scales them down, open `0.png` and `1.png` separately at 100%.

The report samples a 100 × 100 patch in sRGB grayscale. A bright peak is a local maximum among eight neighbors that rises at least 5 levels above the mean of eight points about 3 pixels away. Strong peaks rise at least 12 levels and are included in the bright count. Reflections, edges and compression affect both counts. Compare mean brightness too, since darkening a frame can lower the count. These figures cannot diagnose faulty sensor pixels.

Reopen the PSD to confirm the layers, check the JPEG color and dimensions and keep the previous edit. For Lightroom round trips, import only the intended PSD or TIFF and verify its catalog path and count.
