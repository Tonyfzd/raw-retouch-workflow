# RAW compatibility

[简体中文](raw.md) · **English** · [Project home](../README.en.md)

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

The following results come from Windows tests on individual files. The four public camera files came from the [CC0 sample collection](https://github.com/tellodaniel/revelraw-sample-raw-files). The repository includes a synthetic DNG generator so `npm test` can verify the decoding path offline.

| Sample | Preview | 16-bit TIFF |
| --- | --- | --- |
| Sony α7 III, ARW | Embedded | 6024 × 4024 |
| Canon EOS 5D Mark IV, CR2 | Embedded | 6744 × 4502 |
| Canon EOS R, CR3 | Embedded | 6742 × 4498 |
| Fujifilm X-T4, RAF | Embedded | 6246 × 4170 |
| Nikon Z f, NEF | Embedded | Local decode failed on this sample. Use Lightroom. |
| Synthetic uncompressed DNG | Half-size sensor decode | 240 × 160, verified through layer preparation |
