# Try Z Process on one TIFF

[简体中文](zprocess.md) · **English** · [Project home](../README.en.md)

[Z Process Community](https://github.com/ryugen1221/z-process-community#use) supplies the workstation, model packs and [local API](https://github.com/ryugen1221/z-process-community/blob/main/API.md). This repository includes three recipes by ShibaInuEZIO and a local adapter. Install the workstation and models separately.

## Prepare one frame

1. Follow the [upstream instructions](https://github.com/ryugen1221/z-process-community#use) for your platform. Verify SHA256SUMS, extract the whole archive, install the desired modules and open the workstation. SCUNet requires the AI denoise model pack. Restart after changing modules. The integration was tested on Windows x64 1.7.0 R4 Beta.
2. Follow the [quick start](../README.en.md#quick-start) in this repository. The Node.js adapter calls the local API directly. No separate Python bridge is needed.
3. Choose one frame marked **要修** (Edit). In a Lightroom virtual copy, set lens corrections, white balance, crop and basic tones. Export a flat, upright, three-channel 16-bit RGB TIFF with an embedded sRGB profile. Alternatively, use `frame.tif` from [LibRaw](raw.en.md). Skip additional denoising if the file already looks clean.

## Pick a recipe

| Recipe | Settings in workstation units | Inspect |
| --- | --- | --- |
| [guided](../workflows/zprocess/guided.json) | Guided denoising at 0.20 | Shadow grain, fine lines and hair |
| [scunet](../workflows/zprocess/scunet.json) | Local SCUNet at 0.16 | Texture loss and waxy surfaces at 100% |
| [overcast](../workflows/zprocess/overcast.json) | Exposure +0.15, saturation +0.05, tonal contrast +0.04, no denoising step | Highlight headroom, skin and shadow noise |

Each recipe exports a 16-bit TIFF. Compare variants from the same input and give each run a new folder.

```sh
node cli.js zprocess-check guided
node cli.js zprocess work/export/frame.tif work/zp-01 guided
```

The first command checks the workstation and recipe. The second passes one local TIFF path. The output folder contains the workstation receipt and a summary called `zprocess.json`. Its `tiff` field gives the actual output filename. The adapter checks the receipt, dimensions, bit depth and sRGB profile. Both denoise recipes request subject protection. If the engine reports `region: image`, processing covered the whole frame. Review `warnings` before assuming a subject mask was applied.

## Compare and finish

This PowerShell example uses the previous output. Adjust 190 and 320 to the top-left corner of a suitable 100 × 100 patch, allowing three pixels of extra margin. Open `work/zp-review/index.html` and compare shadows and contours at similar brightness. The last two steps are optional. The final command requires Windows desktop Photoshop.

```powershell
$r = Get-Content work/zp-01/zprocess.json -Raw -Encoding utf8 | ConvertFrom-Json
$tiff = Join-Path 'work/zp-01' $r.tiff
node cli.js compare work/export/frame.tif $tiff work/zp-review 190 320
node cli.js prepare $tiff work/zp-layers
.\photoshop\finish.ps1 -Job work/zp-layers -Mix 0 -Edges 20
```

Mix 0 keeps the smoothing layer available at zero opacity. Check the mask and watch for edge halos. Import only the approved result into Lightroom. The synthetic test verifies the handoff. Judge photographic quality on each actual frame.

## Connect an assistant

```powershell
$env:RETOUCH_ZPROCESS = '1'
npm run setup -- codex
npm run doctor
```

Merge the generated snippet using the [client guide](deploy.en.md) and reload MCP. For an existing `raw_retouch` service, add `RETOUCH_ZPROCESS=1` to its environment. This enables two optional tools. Use paths relative to `RETOUCH_ROOT`, which defaults to `work/photos/` in generated configurations.

- Call `zprocess_check` with `{"recipe":"guided"}` to check the connection, modules and recipe.
- Call `zprocess_tiff` with `{"file":"export/frame.tif","output":"zp01","recipe":"guided"}`. Pass its returned `tiff` path directly to `compare_photos` or `prepare_tiff`.

> Test only my first selected frame. Preserve originals and previous edits. Check Z Process and try guided and scunet separately on the same 16-bit sRGB TIFF. Report the actual region, warnings and matching shadow and fine-edge crops at 100%. Stop before any batch processing, uploads or additional denoising.

## Connection issues

The workstation refreshes its session information on startup. For a custom location, set `ZPROCESS_DATA_ROOT` to the absolute folder containing the `AI` subfolder. Keep `endpoint.json`, tokens and receipts with private paths local. The adapter connects only to 127.0.0.1 and leaves sidebar cloud chat unused. Review file and upload settings in third-party assistants separately. If a large job times out, inspect the workstation and output folder before retrying.
