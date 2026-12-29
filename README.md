# ShibaRAW — AI Photography Workflow

*Your photos. Your style. Your local AI.*

**简体中文** · [English](README.en.md)

用 Lightroom Classic 和 Photoshop 处理背光、阴天和长焦照片。保留原片，让暗部颗粒不那么显眼，同时检查细线有没有变软。附本地选片页、可复用的修图脚本、画质对比页和 AI Agent 接口。

## ShibaRAW 本地工作台

**[v2.9.0-rc.1 · Windows x64 预发布版](https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.0-rc.1)**　现已合入 `main` 并发布未签名预发布候选包（`Setup` / `Portable` / `SHA256SUMS.txt` / `update-manifest.json`；macOS 实机验收暂缓，Windows 正式签名版待证书就绪）。

**[多对象标注与局部 AI 修图（v2.4 Beta – v2.9）](docs/region-editing.md)**　提供完整的本地 16 位多对象局部工作流，详见 [离线标注原型](docs/prototypes/region-notes.html) 与 [用例清单](docs/test-cases.md)：
- **v2.4 Beta – v2.6**：最多 12 个对象与多条要求（调整/保护/锁定/检查）、16 位局部渲染（锁定区像素零偏移）、点选与画笔修边、本地理解要求与低置信度门禁、按对象主修/评审与独立接受/拒绝/重做。
- **v2.6.1**：权威底图绑定与导入预检（错图 `mismatch` 硬拦）、异步修订隔离、单层草稿恢复与未知版本只读保护。
- **v2.7**：按区域暗部降噪（`chroma` / `DRUNet` / `SCUNet`）、细节保护、重叠策略（优先级/混合）、`Fit`/`100%`/`200%` 缩放与平坦/细节样区 QA。
- **v2.8**：脱敏连拍模板、三栏叠层联系表（匹配/复核/未匹配）、3 图试跑门禁、错配隔离与批次安全回滚。
- **v2.9**：Photoshop 16 位分层交接包（可编辑蒙版 + 置顶双锁 `[LOCKED]`，已实机通过 Adobe Photoshop 2026 读回）、Lightroom 全局纯净 `.xmp` 与按需独立 16 位 TIFF（已通过 Adobe XMPScript 读回；可丢弃目录 GUI 导入待手工复核）、脱敏可迁目录交付归档与 SHA-256 复验。

**[v2.1 – v2.4 · 个人审美与参考调色](docs/studio.md#对比并学习v24-预览)**　在「调色工作室」导入参考作品、手动调色或运行「一键精修」，再点「对比并学习」记录分题材偏好（0–100% 强度、RGB 暗部/高光护栏与 XMP 旁车预检）。下一张同题材照片可用「按我的审美」起调。默认离线，主修和评审可自由组合。Codex 看图、Antigravity 看图或统计分析需要本机 CLI 和逐次授权。

**[桌面端基础与离线更新（v2.0+）](desktop/README.md)**　Windows 桌面版内置本地 Studio、主体识别与降噪运行库，支持在「模型与环境」临时指定 CPU 运行 DRUNet / SCUNet（重启后恢复自动选择）、默认模式合格首块异常单次 CPU 重试、RAW 内嵌预览/显影基准区分及离线更新清单校验。

[直接修 FINE JPG](docs/studio.md#直接修-fine-jpg) · 无需配对 RAW，即可选片、调色、按题材降噪并导出独立成片。

**v1.1.0**　[AI 主体保护与自适应锐化](docs/studio.md#ai-主体保护与自适应锐化)支持预览蒙版、按顺序加选和减选最多 24 笔，以及撤销和继续编辑。执行 `npm ci` 后，可选运行 `npm run setup:subject` 安装本地识别组件，重启工作台即可使用。手动保护和锐化无需模型，锐化默认关闭。保护区也会保留原有噪点，交付前请在 100% 下检查主体与背景的交界。

**v1.0.0**　在[降噪实验室](docs/studio.md#局部保护与-photoshop-回流)选取要保留的细节，生成带羽化过渡的独立版本。Windows Photoshop 处理后可将 16 位 TIFF 送回工作台继续调色。两项操作都保留原来的交付选择。[高像素 RAW 实测](docs/raw.md#高像素-raw-实测)涵盖 46、61、102 MP 样片。

安装 Node.js 22.12+ 后，在仓库根目录执行以下命令。首次使用可点「试用合成示例」，在同一个页面完成选片、降噪对比、调色、任务恢复和成片核对。

```sh
npm ci
npm run studio -- --open
```

[工作台使用指南](docs/studio.md) · [English guide](docs/studio.en.md) · 默认仅监听 `127.0.0.1:4317`。工作台使用本地轻量模型评估预览图清晰度，选片由用户确认。可直接使用局部平滑、边缘精修和中值滤波，按需连接 Z Process。

**v0.9 · [多尺寸交付、品牌边框与可选签名水印](docs/studio.md#专业批次交付)**　在「成片交付」先补齐导出，再勾选原尺寸或长边 3840、2048、1080 像素。可实时预览柔焦背景、圆角投影、自动匹配 20 个相机品牌图标（未识别回退通用相机图标，支持自由修改图标与机型文字）以及可选透明 PNG/SVG 摄影标识水印。分享批次用匿名编号，移除原始元数据并校验 SHA-256。边框、参数与水印均默认关闭。

**v0.8 · [恢复显影失败的 RAW](docs/studio.md#恢复单张-raw)**　能预览却无法显影时，在「任务队列」找到失败的基准，点「恢复」。可以转换独立副本或手动关联同帧 DNG。对照两张图确认后，工作台继续处理该帧尚有效的任务。其他照片无需等待。

[题材 Skill 与 MCP 联调](docs/studio.md#题材复核与-agent-协作) · [多品牌 RAW 支持与实测](docs/raw.md)

**v1.2 试验版**　[降噪实验室](docs/studio.md)新增星空银河、建筑空间、鸟类与野生动物、微距生态四种题材。切换题材不会改动照片。打开降噪候选，选择轻度、均衡或强力，再生成全图或局部自适应版本。默认关闭，原片和交付选择保持不变。

打开[调色工作室](docs/studio.md#调色工作室)，从基准或降噪版开始，试用十四套风格、自动明暗和八个色域的饱和度调整。可在本地保存配方，生成独立的 16 位 sRGB TIFF，并指定用于 JPEG 交付的版本。

## 原有命令行和 Adobe 流程

```text
相机预览 → 本地选片页 → 人工勾选 → 选单 JSON
                                     ↓
RAW → Lightroom 虚拟副本 → 快照 → 降噪、影调与主体蒙版
                                     ├─ 满意 → 导出 JPEG
                                     └─ 16 位 TIFF → 本地降噪 → Photoshop 分层
                                                                   ↓
                                          旧版 vs 新版 → 画质复核 → 交付
```

| 需要做什么 | 入口 |
| --- | --- |
| 查调色思路、按问题纠偏 | [14 种配方与 8 项纠偏](docs/grading.md) |
| 不用照片先跑通流程 | [合成样图](#快速体验) |
| 让本地 Agent 协作 | [部署、MCP、提示词与 Z Process](docs/agents.md) |
| 从 RAW 开始精修 | [多品牌 RAW 指南](docs/raw.md) · [参数示例](agent/recipe.json) |
| 检查颗粒、亮度和涂抹 | [局部复核](#局部复核) |

## 快速部署到本地 Agent

### 一键部署提示词（直接复制发给本地 AI Agent）

在 **Antigravity、Codex、Claude Code、Cursor、VS Code / Copilot、Gemini CLI、OpenCode** 等支持终端的本地 AI Agent 中，直接粘贴下面这段提示词即可完成拉取、依赖安装、MCP 接入与自检：

```text
请帮我在本机一键部署并验证 ShibaRAW（https://github.com/Tonyfzd/raw-retouch-workflow.git）：
1. 先检查本机 Node.js（需 >= 22.12.0）与 npm 版本；如果当前目录不是该仓库，请先克隆仓库并进入根目录（PowerShell 若拦截 npm.ps1，改用 npm.cmd）。
2. 执行 `npm ci` 按锁文件安装依赖。
3. 按你当前所在的客户端类型（antigravity / codex / claude / cursor / vscode / gemini / opencode），运行 `npm run setup -- <client> --install` 安装本机 MCP 配置（若目标配置文件已存在，不要覆盖，改用 `npm run setup -- <client>` 生成片段并告诉我如何安全合并）。
4. 运行 `npm run doctor` 和 `npm test` 验证本地 stdio MCP 与核心流程，汇报真实执行结果与配置文件路径。
5. 完成后不要读取我的私人照片，也不要对外暴露本机端口；询问我是否需要立即启动工作台（`npm run studio -- --open`），或按需安装可选本地 AI 模型（主体识别 `npm run setup:subject` / 开源 AI 降噪 `npm run setup:denoise:gpu`）。
```

### 手动命令行部署

克隆后在项目根目录用 Node.js 22.12+ 和 npm 运行以下任一命令。第一次没有 node_modules 时自动按锁文件安装依赖。更新旧项目后先执行 `npm ci`。

```sh
npm run setup
npm run setup -- codex --install
npm run setup -- antigravity --install
```

第一条生成所有客户端的配置和提示词，不写客户端目录。后两条分别在当前项目安装一个客户端的配置，不覆盖已有文件。可选 Claude Code、Cursor、VS Code、Gemini CLI、OpenCode，另提供 Claude Desktop 和通用 stdio 片段。

**[部署、MCP 与提示词](docs/agents.md)　·　[多品牌 RAW 支持及实测](docs/raw.md)　·　[开发路线图](docs/roadmap.md)**

## 直接处理多品牌 RAW

```sh
node cli.js raw-sheet work/photos/raw work/first-sheet
node cli.js develop work/photos/raw/frame.ARW work/first-frame
node cli.js prepare work/first-frame/frame.tif work/first-layers
```

选片页优先提取相机预览，显影命令单独解码原片。具体机型与压缩方式决定兼容性，失败时可从 Lightroom 接续。

## 调用调色配方

在 Agent 中说“调用航展背光，检查白点和涂抹，先给方案”。也可在项目根目录直接运行以下命令。

```sh
node cli.js grade
node cli.js grade 航展背光 白点 涂抹
npm run guide
```

最后一条命令生成本地交互手册 `work/grade.html`。选择场景和问题即可复制调用语句。查询不会读取图片或调整显影。

## 快速体验

使用 Node.js 22.12 或更新版本和 npm。在项目根目录运行以下命令。Windows PowerShell 若拦截 npm.ps1，可使用 npm.cmd。

```sh
npm ci
npm test
npm run demo
```

最后一条命令在 `work/demo-随机串/` 生成合成测试图和以下内容。没有 Adobe 软件或 GPU 也能运行。

- `sheet/index.html` 用浏览器选片，导出包含待定、要修、跳过状态的 JSON。
- `job/` 包含 16 位源图副本、平滑图层和透明边缘蒙版。
- `compare/index.html` 可拖动分界线，切换整图、局部与检测框。演示对比的是中间图层，尚未经过 Photoshop。
- `compare/report.json` 留存样区位置和两组统计。

## 处理自己的照片

CLI 的每个输出目录必须是新路径。命令示例基于 Windows PowerShell，输入路径请换成本机已有的文件。不同阶段可以单独使用。

### 1. 选片

```powershell
node cli.js cull "E:/Session/previews" work/sheet-01
```

使用与 RAW 同主名的 JPEG 或 PNG 预览，单目录、非递归。打开输出的 index.html，完成选择后点“导出选单”。选单下载到浏览器设置的目录，刷新前请保存。缩略图适合构图初筛，焦点和抖动请回到原尺寸确认。

### 2. Lightroom 显影

在 Lightroom Classic 中按选单核对源文件，先建虚拟副本并保存快照（参考 [工作台指南](docs/studio.md) 与 [参数示例](agent/recipe.json) 控制暗部亮度和锐化）。需要分层处理时导出单层 **16 位 RGB TIFF，嵌入 sRGB，方向已旋正**。保留同裁剪的旧版供比较。本地 LibRaw 分支不读取 Lightroom 调整。

### 3. 准备图层与精修

按需任选一种准备方式。标准路径只做轻度平滑。可选路径需要自行安装 waifu2x-ncnn-vulkan，将 models-upconv_7_photo 放在可执行文件同级，并确保本机 Vulkan 可用。

```powershell
node cli.js prepare work/export/frame.tif work/frame-01
# 或启用本机照片模型
node cli.js prepare work/export/frame.tif work/frame-ai C:/Tools/waifu2x/waifu2x-ncnn-vulkan.exe
```

在安装了支持 COM 和 JSX 的 Photoshop 的 Windows 桌面，使用上一步的任务目录。

```powershell
.\photoshop\finish.ps1 -Job work/frame-01 -Mix 58 -Edges 29
```

生成 `natural.psd` 与 `natural.jpg`。可选 `-Lift` 用于中间调偏暗的照片。脚本会启动或连接 Photoshop，保留其他已打开的文档，拒绝覆盖同名成片。相同任务需重跑时请用新目录。

### 局部复核

```powershell
node cli.js compare work/previous/frame.jpg work/frame-01/natural.jpg work/review-01 300 250
```

打开 `work/review-01/index.html`。最后两个参数为 100×100 像素样区左上角坐标，左上角原点为 0，四周各需额外 3 像素。输入须同尺寸同构图，程序检查尺寸和方向，不自动对齐。另选一块细线密集区域观察是否有光晕。

## 可选接入 Z Process

安装并启动 [Z Process Community 工作站](https://github.com/ryugen1221/z-process-community#use) 后，可在 Lightroom 或 LibRaw 显影与 Photoshop 分层之间试修一张 **16 位 sRGB TIFF**。保留原片和现有流程。三套配方由 ShibaInuEZIO 编写，工作站和模型由上游项目提供。

```sh
node cli.js zprocess-check guided
node cli.js zprocess work/export/frame.tif work/zp-01 guided
```

可选 `guided` 轻度降噪、`scunet` AI 降噪或 `overcast` 阴天提亮。查看 `work/zp-01/zprocess.json` 中的文件名、实际处理区域和警告。使用过降噪后，Photoshop 的 Mix 从 0 开始。

[接入指南、MCP 参数和可复制提示词](docs/agents.md#z-process-接入) · [三套工作站配方](workflows/zprocess) · [上游本机接口](https://github.com/ryugen1221/z-process-community/blob/main/API.md)

## 边界

- `v2.9.0-rc.1` Windows x64 预发布包未签名（`NotSigned`），首次运行可能触发 SmartScreen「未知发布者」提示，请先核对 Release 页 `SHA256SUMS.txt`；macOS 实机验收与正式代码签名单独跟踪。
- 相机原片、照片、模型、Adobe 软件和第三方 Lightroom 桥接插件都由使用者在本地提供。
- `work/` 默认被 Git 忽略。导出可能保留 EXIF、定位和作者信息，公开照片前自行检查。不要把工作目录整体提交。
- 选片和对比页均可离线打开，移动页面时一并移动同目录的配图。第三方 Agent 的对话与文件权限由其客户端管理。
- [项目技能](.agents/skills/raw-retouch/SKILL.md) 说明如何串联工具。使用 CLI 不要求安装 Agent。
