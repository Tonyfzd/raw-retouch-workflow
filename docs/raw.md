# 多品牌 RAW

**简体中文** · [English](raw.en.md)

## 高像素 RAW 实测

从 [raw.pixls.us](https://raw.pixls.us/) 取三张 CC0 样片（编号 2788、3480、4495），分别核对源文件 SHA-256。在 Windows、Node 24.18.0 上，每个样本和版本各用一个新进程运行一次全尺寸 `develop()`，记录 `process.resourceUsage().maxRSS`。下表单位为 MiB。三个输出 TIFF 的 SHA-256 均与各自的 v0.9.0 结果相同。

| 样本 | 交付像素 | v0.9.0 峰值 | v1.0.0-rc.1 峰值 |
| --- | --- | ---: | ---: |
| Nikon Z 7 · NEF | 8288 × 5520 | 1585 | 1237 |
| Sony α7R IV · ARW | 9568 × 6376 | 1915 | 1506 |
| Fujifilm GFX100S · RAF | 11662 × 8746 | 3215 | 2502 |

解码线程直接移交完整的像素缓冲区，释放 WASM 内存后才开始编码 TIFF。此处只测显影，工作台、降噪和 Photoshop 还会占用额外内存。

### Adobe DNG Converter 实机检查

在已安装转换器的 Windows 或 macOS 上运行 `npm run verify:dng -- "sample.NEF"`，传入一张能读取预览的非 DNG 相机 RAW。转换器只接收副本。脚本在 `work/` 的独立目录保留两张预览和转换产物，核对同帧信息、源文件与 XMP。请对照两张预览，尤其留意 `toneWarning`。

Windows 和 [macOS Apple Silicon](https://github.com/Tonyfzd/raw-retouch-workflow/actions/runs/50614840771) 均使用 Adobe 转换器完成 Z 7 样片的同帧核验和 8288 × 5520 显影，原件哈希未变。加入 16 位机内预览色彩/影调校准后，Windows 上 `npm run verify:dng` 复测 Z 7 样片为 `toneWarning: false`，交付前仍建议在 100% 下核对细节与白平衡。

## Nikon 高效率 NEF（HE / HE*）桥接与 16 位机内色彩校准

- **Nikon HE / HE\*（`NEFCompression` 13 / 14）兼容**：内置 `libraw-wasm` 1.6.0 暂不支持 Nikon Expeed 7 的高效率压缩（TicoRAW），原生解码会返回 `RAW_DECODE`。
  - **Studio 工作台**：默认在检测到本地 `RETOUCH_LIBRAW`（原生 LibRaw 0.22+ `dcraw_emu` 可执行路径）或标准位置安装的 Adobe DNG Converter 时自动执行只读隔离桥接（复制独立副本、校验原片与 XMP SHA-256、验证 DNG 容器和同帧元数据后解码为 16 位 sRGB TIFF；可通过 `RETOUCH_AUTO_BRIDGE=0` 关闭）。未安装转换器时回退到手动 DNG 恢复流程。
  - **命令行**：`node cli.js develop <raw-file> <new-dir> --bridge`（或设置 `RETOUCH_RAW_BRIDGE=1`）启用同款隔离桥接；`npm run bench:raw` 默认保持仅测原生 `libraw-wasm`。
- **16 位机内色彩与影调校准（`colorProfile: 'camera'`，默认开启）**：显影时先以 `noAutoBright` 保留高光余量，再结合同一张 RAW 内的机内 JPEG 预览（防镜头畸变干扰的共享亮度单调曲线 + 平滑区域线性 3×3 白平衡与色彩精调，支持黑白 Picture Control，且对画幅不符或低相关性预览自动跳过），**全程仅作用于 16 位传感器像素**，不替换任何细节像素。若需未校准的 LibRaw 中性基线，命令行可加 `--neutral`。

## 两条独立路径

- **Lightroom Classic** 适合需要相机配置文件、镜头校正、蒙版、AI 降噪或沿用旧显影的照片。先按机型和版本核对 [Adobe 支持表](https://helpx.adobe.com/camera-raw/desktop/dng-and-file-formats/camera-raw-plug-supported-cameras.html)，然后按[显影手册](editing.md)从虚拟副本开始。
- **本地 LibRaw** 使用随 npm 依赖安装的 [libraw-wasm](https://github.com/ybouane/LibRaw-Wasm)，从传感器数据生成带 sRGB 配置的 16 位 TIFF。不需要 Adobe 账号，也不会应用 Lightroom 目录调整、XMP、裁剪或厂商创意风格。最终颜色和可见像素范围可能不同，不能直接假设与 Lightroom 版对齐。

## 可识别的 21 种文件后缀

| 相机系列或容器 | 后缀 |
| --- | --- |
| Nikon | NEF、NRW |
| Canon | CR2、CR3、CRW |
| Sony | ARW、SR2、SRF |
| Fujifilm | RAF |
| OM System / Olympus | ORF |
| Panasonic | RW2、RAW |
| Pentax、Leica | PEF、RWL |
| Hasselblad、Phase One | 3FR、FFF、IIQ |
| Samsung、Sigma、Minolta | SRW、X3F、MRW |
| DNG，包括部分手机和相机 | DNG |

文件名匹配不区分大小写，后缀用于筛选候选文件，品牌以实际元数据为准。具体机型、固件、压缩模式和编译选项影响解码。对大于 512 MiB 的单文件或超过 120 秒的单次解码，本项目会停止并提示改用外部显影。只处理可信文件。

## 从选片到精修

```sh
node cli.js raw-sheet work/photos/raw work/photos/sheet01
node cli.js develop work/photos/raw/frame.ARW work/photos/dev01
node cli.js prepare work/photos/dev01/frame.tif work/photos/job01
```

1. 单个目录内逐张处理，不递归，不跟随目录中的符号链接。打开 sheet01/index.html。优先读取足够大的机内 JPEG，读取不到时尝试半尺寸传感器解码。预览只做选片。
2. 查看 sheet01/manifest.json。total 为候选文件数，ready 为可选数量，skipped 按冲突组或单个失败项列出。不同后缀同主名都会跳过，分目录处理后再试。每个目录保存自己的选单和清单，read_selection 的主名只能在对应清单中使用。
3. 从清单核实原始扩展名和源文件，单独执行 develop。只有三通道 16 位传感器解码成功才可输出 frame.tif 和 develop.json。无权访问、解码失败或未支持的压缩请转 Lightroom 或厂商软件。不要把预览放大替代原片。
4. 可继续执行 prepare 和 [Photoshop 分层](../README.md)。切换到外部显影时，直接从已旋正的单层 16 位 sRGB TIFF 接续。每次用一个新输出目录。

## 验证记录

下表记录本次 Windows 本地样本结果，仅说明对应样本。八个外部文件来自 [CC0 相机测试集](https://github.com/tellodaniel/revelraw-sample-raw-files)，未包含在仓库中。

| 样本 | 选片 | 直接解码 16 位 TIFF |
| --- | --- | --- |
| Sony α7 III · ARW | 机内预览 | 6024 × 4024 |
| Canon 5D Mark IV · CR2 | 机内预览 | 6744 × 4502 |
| Canon EOS R · CR3 | 机内预览 | 6742 × 4498 |
| Fujifilm X-T4 · RAF | 机内预览 | 6246 × 4170 |
| Nikon Z 6 · NEF | 机内预览 | 6064 × 4040 |
| OM Digital OM-1 · ORF | 机内预览 | 5220 × 3912 |
| Panasonic DC-G9 · RW2 | 机内预览 | 5208 × 3904 |
| Ricoh GR III · DNG | 机内预览 | 6020 × 4024 |
| Nikon Z f · NEF | 机内预览 | 直接解码失败，单独转无损 DNG 后得到 6064 × 4040 |
| 合成未压缩 DNG | 半尺寸解码 | 240 × 160，已接续 prepare |

用 `npm test` 可离线复测合成 DNG 和失败隔离。测试不依赖个人照片。

## 批量复测

```sh
npm run bench:raw -- --limit 100 --full first work/sample-files work/shoot
```

换成一个或多个可信的 RAW 目录。每个目录按文件名排序后均匀抽取最多 100 个普通文件，不递归。用 `--full none` 只测选片，`first` 对每种相机和后缀组合试解第一张成功扫描的照片，`all` 逐张显影。全尺寸 TIFF 会占用大量磁盘空间。输出保存在独立的 `work/raw-bench-<时间戳>/` 中，`report.json` 记录机型、尺寸、耗时和处理前后 SHA-256 是否一致。扫描失败、显影失败或文件校验不一致都返回非零退出码。

Windows 实测 100 张 Nikon Z f NEF 和上述 8 张公开样片，108 张均可预览，108 张校验一致。9 个组合中 8 个能直接输出全尺寸 16 位 TIFF。Z f 这张 NEF 可另用 [Adobe DNG Converter](https://community.adobe.com/havfw69955/attachments/havfw69955/camera-raw/23452/1/DNG%20Converter%20Command%20Line.pdf#page=1) 的 `-c -d <独立空目录> <文件.NEF>` 转无损 DNG，再单独复测该目录。脚本不会自动调用转换器。请保留 NEF 并核对转换后的颜色与细节。
