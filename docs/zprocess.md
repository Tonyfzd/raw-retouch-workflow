# 用 Z Process 试修一张 TIFF

**简体中文** · [English](zprocess.en.md) · [项目首页](../README.md)

[Z Process Community](https://github.com/ryugen1221/z-process-community#use) 提供工作站、模型包和[本机接口](https://github.com/ryugen1221/z-process-community/blob/main/API.md)。本项目提供三套独立配方和调用工具，不分发上游程序和模型。作者 ShibaInuEZIO。

## 安装和输入

1. 按[上游安装说明](https://github.com/ryugen1221/z-process-community#use)选择平台，核对 SHA256SUMS 并完整解压。Windows 按上游说明安装模块后打开工作站。SCUNet 需要 AI 降噪模型包。更换模块后重启应用。这里的实机测试使用 Windows x64 1.7.0 R4 Beta。
2. 在本项目根目录安装依赖并运行测试，见[快速开始](../README.md)。本项目用 Node.js 直接调用本机接口，无需单独运行 Python 桥。
3. 先确定选单里一张“要修”的照片。在 Lightroom 虚拟副本完成镜头、白平衡、裁剪和基础光影后，导出已旋正、单层、三通道、嵌入 sRGB 的 16 位 TIFF。也可以用 [LibRaw 显影](raw.md)生成的 `frame.tif`。已有满意的降噪效果时跳过额外降噪。

## 选一套配方

| 配方 | 作用 | 复核 |
| --- | --- | --- |
| [guided](../workflows/zprocess/guided.json) | 轻度导向降噪，强度 0.20 | 暗部颗粒、细线、头发 |
| [scunet](../workflows/zprocess/scunet.json) | 本机 SCUNet，强度 0.16 | 放大检查纹理和涂抹感，先试一张 |
| [overcast](../workflows/zprocess/overcast.json) | 曝光 +0.15、饱和度 +0.05、影调反差 +0.04，不追加降噪步骤 | 高光余量、肤色和阴影噪声 |

数值使用工作站的参数单位。三套配方均导出 16 位 TIFF。不同版本从同一张输入文件开始，每次使用新目录。

```sh
node cli.js zprocess-check guided
node cli.js zprocess work/export/frame.tif work/zp-01 guided
```

第一行检查工作站和配方。第二行只传一张本地 TIFF 的路径。输出目录内保留上游记录和简报 `zprocess.json`。简报中的 `tiff` 是实际输出文件名。工具会核对回执、尺寸、位深及 sRGB 配置。两套降噪配方均请求主体保护，实际区域由引擎决定。看到 `region: image` 说明实际作用于全图。未确认保护时查看 `warnings`，不要假定已套用主体蒙版。

## 对比与分层

以下 PowerShell 示例使用上一步的结果。将 190、320 换成适合照片的 100 × 100 样区左上角坐标，四周留足 3 像素。在 `work/zp-review/index.html` 中检查同亮度的暗部和轮廓。最后两行按需执行，最后一行需要 Windows 桌面 Photoshop。

```powershell
$r = Get-Content work/zp-01/zprocess.json -Raw -Encoding utf8 | ConvertFrom-Json
$tiff = Join-Path 'work/zp-01' $r.tiff
node cli.js compare work/export/frame.tif $tiff work/zp-review 190 320
node cli.js prepare $tiff work/zp-layers
.\photoshop\finish.ps1 -Job work/zp-layers -Mix 0 -Edges 20
```

Mix 为 0 时保留可调的平滑层，默认不再混入第二次平滑。打开分层文件检查蒙版和锐化白边。仅将确认满意的版本回流 Lightroom。合成图用于验证处理链路，实际观感仍需逐张检查。

## AI 助手

```powershell
$env:RETOUCH_ZPROCESS = '1'
npm run setup -- codex
npm run doctor
```

按[客户端说明](deploy.md)合并生成的配置并重载。已有 `raw_retouch` 服务时只需为它的环境变量添加 `RETOUCH_ZPROCESS=1`。默认配置不增加工具。开启后会多出两个工具，参数路径相对于 `RETOUCH_ROOT`，默认在 `work/photos/`。

- `zprocess_check` 用 `{"recipe":"guided"}` 核对连接、模块和配方。
- `zprocess_tiff` 用 `{"file":"export/frame.tif","output":"zp01","recipe":"guided"}` 处理一张照片，返回的 `tiff` 路径可直接给 `compare_photos` 或 `prepare_tiff`。

> 仅对我选中的第一张照片试修，保留原片和旧版。先检查 Z Process，再从同一张 16 位 sRGB TIFF 分别试 guided 与 scunet。把实际处理区域、警告和同倍率暗部及细线对比发给我。不要自动批量处理、上传或再降噪。

## 连接异常

工作站每次启动都会更新连接信息。自定义数据目录用绝对路径设置 `ZPROCESS_DATA_ROOT`，指向包含 `AI` 子目录的目录。不要分享 `endpoint.json`、令牌或含本机路径的处理回执。适配器只连接 127.0.0.1，不调用侧栏云端对话。第三方助手的文件访问和上传策略由其客户端管理。大图可能超过客户端等待时间，先查工作站和输出目录，再决定是否重试。
