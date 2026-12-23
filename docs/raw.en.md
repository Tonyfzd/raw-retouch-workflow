# RAW compatibility

[简体中文](raw.md) · **English** · [Project home](../README.en.md)

## High-resolution RAW measurements

Three CC0 files from [raw.pixls.us](https://raw.pixls.us/) (IDs 2788, 3480 and 4495) matched the published input hashes. Each file ran once per version in a fresh Windows process with Node 24.18.0. We measured peak RSS in MiB with `process.resourceUsage().maxRSS` for full-size `develop()`. Every output TIFF matched its v0.9.0 SHA-256.

| Camera | Pixels | v0.9.0 peak | v1.0.0-rc.1 peak |
| --- | --- | ---: | ---: |
| Nikon Z 7 · NEF | 8288 × 5520 | 1585 | 1237 |
| Sony α7R IV · ARW | 9568 × 6376 | 1915 | 1506 |
| Fujifilm GFX100S · RAF | 11662 × 8746 | 3215 | 2502 |

The decoder transfers owned pixel buffers and releases the WASM heap before TIFF encoding. Studio, denoising and Photoshop need additional memory.

### Adobe DNG Converter device check

With the converter installed on Windows or macOS, run `npm run verify:dng -- "sample.NEF"` on a non-DNG camera RAW with a readable preview. Only a copy reaches the converter. The script verifies frame identity, RAW and XMP integrity, and keeps the conversion and two previews in a unique directory under `work/`. Compare the previews, especially when `toneWarning` is true.

The Z 7 sample passed frame and source integrity checks on Windows and [Apple Silicon macOS](https://github.com/Tonyfzd/raw-retouch-workflow/actions/runs/50614840771). Adobe conversion and development produced 8288 × 5520 pixels on both platforms. With 16-bit camera-preview tone and color calibration enabled, Windows `npm run verify:dng` now reports `toneWarning: false` on the Z 7 sample; still inspect exposure, white balance and 100% detail before delivery.

## Nikon High Efficiency NEF (HE / HE*) bridge and 16-bit camera color match

- **Nikon HE / HE\* (`NEFCompression` 13 / 14) compatibility**: Bundled `libraw-wasm` 1.6.0 does not decode Nikon Expeed 7 High Efficiency (TicoRAW) compression natively and returns `RAW_DECODE`.
  - **Studio**: Automatically bridges unsupported non-DNG RAWs through a user-configured native LibRaw 0.22+ `dcraw_emu` (`RETOUCH_LIBRAW`) or a local Adobe DNG Converter installation using an isolated read-only copy, source/XMP SHA-256 verification, DNG container checks, and same-frame metadata validation (set `RETOUCH_AUTO_BRIDGE=0` to disable). Without a local converter, Studio falls back to manual DNG recovery.
  - **CLI**: Pass `--bridge` (or set `RETOUCH_RAW_BRIDGE=1`) on `node cli.js develop <raw-file> <new-dir> --bridge`. `npm run bench:raw` remains native-only by default.
- **16-bit camera color & tone calibration (`colorProfile: 'camera'`, enabled by default)**: Develops with `noAutoBright` to keep highlight headroom, then fits a distortion-robust shared monotonic 16-bit luminance curve and smooth-region linear 3×3 white-balance/color refinement against the frame's own camera JPEG preview (preserving neutral grays and Monochrome Picture Controls, and automatically skipping mismatched or low-correlation previews). All output pixels remain 16-bit sensor data. Pass `--neutral` on CLI `develop` for the uncalibrated LibRaw baseline.

## Pick a development path

**Lightroom Classic** supports catalog edits, snapshots, masks, camera profiles and lens corrections. Check the [Adobe camera table](https://helpx.adobe.com/camera-raw/desktop/dng-and-file-formats/camera-raw-plug-supported-cameras.html) for the model and minimum version. Follow the [editing guide](editing.en.md) to preserve existing work.

**Local LibRaw** uses [libraw-wasm](https://github.com/ybouane/LibRaw-Wasm) to render sensor data to a 16-bit sRGB TIFF. This path works independently of Lightroom and ignores catalog settings, XMP adjustments, crops and manufacturer creative looks. Check alignment before comparing across renderers.

## Recognized extensions

The scanner recognizes 21 case-insensitive extensions. Decoding also depends on the camera model, compression mode, firmware and decoder build.

| Camera family or container | Extensions |
| --- | --- |
| Nikon | NEF, NRW |
| Canon | CR2, CR3, CRW |
| Sony | ARW, SR2, SRF |
| Fujifilm | RAF |
| OM System / Olympus | ORF |
| Panasonic | RW2, RAW |
| Pentax | PEF |
| Leica | RWL |
| Hasselblad | 3FR, FFF |
| Phase One | IIQ |
| Samsung | SRW |
| Sigma | X3F |
| Minolta | MRW |
| DNG cameras and phones | DNG |

## From contact sheet to TIFF

```sh
node cli.js raw-sheet work/photos/raw work/photos/sheet01
node cli.js develop work/photos/raw/frame.ARW work/photos/dev01
node cli.js prepare work/photos/dev01/frame.tif work/photos/job01
```

1. Scan one trusted directory at a time. The scanner skips subfolders and symlink entries. It prefers a sufficiently large embedded JPEG and otherwise tries a half-size sensor decode.
2. Open `sheet01/index.html` and check `manifest.json`. The fields `total` and `ready` count files. Each entry in `skipped` can cover multiple conflicting names. For example, the scanner skips both `frame.NEF` and `frame.DNG` in the same folder. Separate them and retry in a new output folder.
3. Keep each selection with its manifest. Match the filename stem to the exact source file and camera before processing. The `develop` command writes `frame.tif` and `develop.json` only after a full three-channel sensor decode.
4. For unsupported files, use Lightroom or the manufacturer's software and resume at `prepare` with a flat, upright 16-bit sRGB TIFF. This project caps individual RAW inputs at 512 MiB and each decoder run at 120 seconds.

## Sample results

The following results come from Windows tests on individual files. The eight public camera files came from the [CC0 sample collection](https://github.com/tellodaniel/revelraw-sample-raw-files). The repository includes a synthetic DNG generator so `npm test` can verify the decoding path offline.

| Sample | Preview | 16-bit TIFF |
| --- | --- | --- |
| Sony α7 III, ARW | Embedded | 6024 × 4024 |
| Canon EOS 5D Mark IV, CR2 | Embedded | 6744 × 4502 |
| Canon EOS R, CR3 | Embedded | 6742 × 4498 |
| Fujifilm X-T4, RAF | Embedded | 6246 × 4170 |
| Nikon Z 6, NEF | Embedded | 6064 × 4040 |
| OM Digital OM-1, ORF | Embedded | 5220 × 3912 |
| Panasonic DC-G9, RW2 | Embedded | 5208 × 3904 |
| Ricoh GR III, DNG | Embedded | 6020 × 4024 |
| Nikon Z f, NEF | Embedded | Direct decode failed. A separate lossless DNG conversion yielded 6064 × 4040. |
| Synthetic uncompressed DNG | Half-size sensor decode | 240 × 160, verified through layer preparation |

## Batch verification

```sh
npm run bench:raw -- --limit 100 --full first work/sample-files work/shoot
```

Supply one or more trusted RAW directories. The command samples up to 100 regular files evenly per directory in filename order, without recursion. Use `--full none` for previews only, `first` for the first successful scan per camera and extension, or `all` for every frame. Allow disk space for full-size TIFFs. Each run creates a separate `work/raw-bench-<timestamp>/` folder. Its `report.json` records camera, dimensions, timing and whether the source SHA-256 matched before and after processing. A failed scan, decode or integrity check returns a nonzero exit code.

On Windows, 100 Nikon Z f NEFs and the eight public samples above yielded 108 previews and 108 matching hashes. Direct full-resolution 16-bit TIFF development succeeded for eight of nine camera and extension combinations. For the failing Z f file, we separately ran [Adobe DNG Converter](https://community.adobe.com/havfw69955/attachments/havfw69955/camera-raw/23452/1/DNG%20Converter%20Command%20Line.pdf#page=1) with `-c -d <new-empty-folder> <file.NEF>` and verified the resulting lossless DNG in a second run. The benchmark never runs the converter automatically. Keep the NEF and verify color and detail after conversion.
