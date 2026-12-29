# ShibaRAW / RAW Retouch Workflow 测试用例文档

[项目首页](../README.md) · [工作台指南](studio.md) · [开发路线图](roadmap.md) · [本地 AI Agent 指南](agents.md)

本文档汇总 **ShibaRAW**（覆盖 `v0.2 – v2.0` 正式桌面版及 `v2.1 / v2.2 / v2.4 / v2.5 / v2.6` 预览特性）的分层测试策略、端到端功能测试用例、安全与隐私红线，以及发布前回归验收清单，适用于本地开发自测、CI 回归与实拍手工验收。

---

## 1. 测试红线与环境约定

1. **原片与旁车只读保护（强制）**
   - 任何涉及真实相机照片（RAW / NEF / DNG / FINE JPEG）的测试，**必须**先将少量样本只读复制到隔离临时目录后再导入或直读。
   - 测试前记录源盘文件的大小、UTC 修改时间（`mtime`）与 SHA-256；测试后逐一复核 100% 一致，且源目录不得新增或修改 `.xmp` 文件。
2. **隐私与仓库卫生（强制）**
   - 严禁将私人目录路径、真实照片文件名、测试输出成片或临时验收日志提交到 Git 仓库（`work/` 与本地交接日志保持忽略）。
3. **外部 AI CLI 与第三方连接默认关闭**
   - 离线本地模式为默认基准；涉及 Codex CLI、Antigravity CLI（统计/ACP 看图）、Z Process 或 Photoshop 的用例必须在独立可控环境下显式授权。
4. **运行环境基线**
   - Node.js `>= 22.12.0`（CI 覆盖 Node 22 / 24 × Ubuntu / Windows / macOS）。
   - 无模型最小环境与已安装本地 ONNX 模型（`u2netp` / `drunet` / `scunet_onnx`）环境均需保证测试通过（无模型时仅允许跳过依赖实模型的用例）。

---

## 2. 测试分层与常用命令

| 层级 | 目标 | 执行方式 | 覆盖范围 |
| --- | --- | --- | --- |
| **L1 单元与接口回归** | 核心算法、HTTP API、状态持久化、安全校验 | `npm test` | `test/*.test.js`（全部 49 个测试文件） |
| **L2 环境与硬件探针** | DNG 桥接、ONNX DirectML/CPU 推理稳定性、运行环境自检 | `npm run doctor`<br>`node scripts/probe-onnx.js`<br>`npm run verify:dng` | 本机解码器、DirectML/CPU 推理阶段诊断、模型校验 |
| **L3 桌面打包与离线发版** | Electron 解包完整性、macOS DMG 挂载、离线清单与回滚 | `ELECTRON_RUN_AS_NODE=1 ShibaRAW.exe scripts/check-desktop-package.js`<br>`bash scripts/check-macos-bundle.sh <app\|dmg>` | Windows/macOS 打包资源、原生依赖、`studio/server.js` 静态路由 |
| **L4 浏览器与实拍 E2E** | 真实交互布局、中英文、16 位渲染、实拍 RAW 画质复核 | 隔离目录启动 `npm run studio`，配合合成 12 帧 + 实拍只读副本 | 完整选片 → 降噪 → 调色 → 评审 → 导出/回写闭环 |

### 自动化测试文件与模块映射

| 模块 | 对应测试文件 |
| --- | --- |
| RAW 解码、色彩还原与 DNG 恢复 | `test/raw.test.js`, `test/raw-color.test.js`, `test/recovery.test.js`, `test/ui-source.test.js` |
| 智能选片、连拍与预览来源 | `test/cull-preview.test.js`, `test/studio.test.js`, `test/v1-features.test.js` |
| 降噪引擎、主体保护与自适应锐化 | `test/denoise-oss.test.js`, `test/subject.test.js`, `test/subject-recovery.test.js`, `test/adaptive.test.js`, `test/quad.test.js`, `test/zprocess.test.js` |
| ONNX 隔离、探针与会话 CPU 策略 | `test/onnx-isolation.test.js`, `test/onnx-probe.test.js`, `test/onnx-session.test.js` |
| 调色内核、参考模仿、分区与 XMP | `test/color.test.js`, `test/grade.test.js`, `test/v13-color.test.js`, `test/profile-xmp.test.js`, `test/cache-mask.test.js` |
| Agent 一键精修、多轮评审与 ACP 看图 | `test/agent-grade.test.js`, `test/agy-vision.test.js` |
| 本机分题材 A/B 个人审美偏好（v2.4） | `test/preference.test.js`, `test/preference-rounds.test.js` |
| 多对象局部修图、点选、标注理解、按对象 AI 评审、安全绑定与局部降噪细节（v2.4 Beta–v2.7） | `test/regions-v24.test.js`, `test/regions-v25.test.js`, `test/regions-ui.test.js`, `test/regions-v26.test.js`, `test/regions-safety.test.js`, `test/regions-safety-ui.test.js`, `test/regions-v27-core.test.js`, `test/regions-v27-http.test.js` |
| Lightroom / Photoshop 协作 | `test/v14-adobe.test.js`, `test/xmp-review.test.js`, `test/ps-return.test.js`, `test/ps-retry.test.js` |
| 批处理流水线、一致对齐、归档与交付 | `test/v15-pipeline.test.js`, `test/workflow.test.js`, `test/delivery.test.js`, `test/batch-recovery.test.js`, `test/studio-roundtrip.test.js` |
| 桌面端、离线发版、MCP 与回归修复 | `test/v20-desktop.test.js`, `test/desktop-beta.test.js`, `test/offline-check.test.js`, `test/prepare-desktop-release.test.js`, `test/rc-channel.test.js`, `test/bridge.test.js`, `test/review-fixes.test.js` |

---

## 3. 分模块详细测试用例

> 优先级说明：**P0**（阻塞发布/合并）、**P1**（核心功能回归）、**P2**（边界/体验增强）。

### M1. 项目管理、直读导入、缓存治理与冷备归档

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-101** | P0 | 合成练习项目创建与扫描 | Studio 已启动 | 点击新建项目 → 选择「合成 12 帧练习」 | 成功生成 12 帧，扫描队列全部完成，无失败任务，缩略图全部正常加载 | `studio.test.js` |
| **TC-102** | P0 | 本地文件夹直读（`openFolder`）与路径安全校验 | 存在含照片的隔离目录 | 1. 直读合法本地绝对路径<br>2. 尝试 UNC 网络路径、工作台内部目录或空目录 | 1. 不复制原片，按自然序导入全部受支持照片<br>2. 非法路径、UNC 或内部工作目录被 400 拒绝并给出清晰双语提示 | `v20-desktop.test.js` |
| **TC-103** | P1 | `studio.json` 原子持久化与 `.bak` 损坏恢复 | 已有项目与选片记录 | 破坏主 `studio.json` 为无效 JSON 后重启服务 | 自动回退读取 `studio.json.bak`，项目、选片与版本记录无丢失 | `review-fixes.test.js` |
| **TC-104** | P1 | 选片与缓存清理安全性 | 项目含已选用版本、排队任务和闲置中间版本 | 执行缓存统计（`/cache`）并触发「清理闲置缓存」 | 仅删除未引用中间版本；已选版本、关联蒙版基图、排队/运行任务依赖文件与原片完整保留 | `cache-mask.test.js`, `v1-features.test.js` |
| **TC-105** | P1 | 项目多维筛选与冷备归档 | 多个项目含客户、标签、状态、机型与星级元数据 | 按客户/标签/状态/机型/星级筛选；对目标项目执行冷备归档 | 筛选结果准确；归档生成含 SHA-256 清单的独立归档包，归档期间阻止并发删除/编辑 | `v15-pipeline.test.js` |
| **TC-106** | P2 | 安全删除项目与并发锁 | 项目存在上传或导出任务 | 1. 导出进行中尝试删除项目<br>2. 空闲后删除项目 | 1. 返回明确提示并拒绝删除<br>2. 删除成功并自动切换至下一项目 | `batch-recovery.test.js` |

### M2. 智能选片、连拍去重与预览来源标识

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-201** | P0 | 智能评分、EXIF 提取与风险提示 | 含高 ISO / 慢快门 / 过曝样本 | 扫描完成后查看右侧详情栏 | 正确显示机身/镜头/焦段/光圈/快门/ISO、清晰度得分与高 ISO/慢快门风险提示 | `studio.test.js` |
| **TC-202** | P1 | 时间窗连拍分组与「一键仅留最佳」 | 含连续拍摄的相似连拍组 | 筛选相似组 → 点击「仅留最佳」 | 同组内仅最高分/最佳帧标记为 `edit`，其余自动标记为 `skip` | `studio.test.js` |
| **TC-203** | P1 | 选片标记、星级与 `Ctrl+Z` 原子撤销 | 已完成扫描的项目 | 连续修改多张照片标记/星级或执行「仅留最佳」→ 触发撤销 | `restoreMarks` 原子恢复原有标记与星级；最多保留 40 步历史 | `v1-features.test.js` |
| **TC-204** | P1 | 预览来源与尺寸显式区分（RAW 内嵌 vs 显影基线） | 含未显影 RAW 与已显影 RAW | 在选片详情切换「扫描预览」与「已显影基线」 | 明确标注「RAW 内嵌预览」与「显影底图」，分开展示扫描尺寸与全尺寸显影像素，切图/切项目不串状态；缺失 JPEG 画质标记时显示「画质未知」 | `cull-preview.test.js`, `ui-source.test.js` |
| **TC-205** | P2 | 中英文切换与窄屏布局检查 | 任意已加载项目 | 在选片/降噪/调色页切换 `EN` / `ZH`，并在 `1016px` 及窄屏视口检查 | 所有标签、按钮与提示完整翻译，无硬编码漏译，零水平滚动条溢出，侧栏 `SCUNet AI` 无截断 | 浏览器 E2E |

### M3. RAW 显影、Nikon NEF HE 桥接与单帧 DNG 恢复

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-301** | P0 | 标准 RAW 16 位全尺寸显影与色彩还原 | 标准支持 RAW（NEF/CR3/ARW/RAF/DNG 等） | 触发基准显影（`original`） | 输出 16 位无损 RGB TIFF，保留 ICC 色彩配置与完整分辨率；机内色彩校准相关性良好且中性灰无明显偏色 | `raw.test.js`, `raw-color.test.js` |
| **TC-302** | P0 | Nikon Zf 高效率压缩 `NEF HE / HE*` 自动桥接 | 本机已安装 Adobe DNG Converter（或配置原生 LibRaw 0.22+）；使用只读副本 | 对 `NEF HE` 样本发起显影或降噪试样 | 自动以只读隔离副本完成桥接解码（`adobe-dng+libraw-wasm`），产出完整 6064×4040 16 位底图，源盘文件零改动 | `raw.test.js`, 实拍 E2E |
| **TC-303** | P0 | 无解码器时的 `RAW_DECODE` 诊断与单帧恢复流 | 禁用自动桥接环境加载 `NEF HE` 或不受支持 RAW | 1. 触发 `original` 失败<br>2. 通过 `POST /recover?op=adobe` 或手动上传 DNG 生成候选<br>3. 核验后 `op=accept` | 1. 任务报错 `RAW_DECODE` 且 `canRecover: true`，提示清晰<br>2. 校验机型、拍摄参数、比例与原片/XMP SHA-256 一致<br>3. 接受后自动恢复下游已排队的降噪/调色任务 | `recovery.test.js` |
| **TC-304** | P1 | 单帧恢复防误关联校验 | 处于 `canRecover` 状态的 RAW | 上传不同机型/比例/拍摄时间的 DNG，或在生成候选后修改源文件 | 明确拒绝并报错（`Frame mismatch` / `RAW / XMP changed`），绝不写入错误底图 | `recovery.test.js` |

### M4. 降噪实验室、AI 主体保护、GPU/CPU ONNX 与四宫格 QA

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-401** | P0 | 零下载内置引擎（`local` / `chroma` / `median`）16 位降噪 | 已显影 16 位底图 | 发起多引擎对比试样 | 全部输出 16 位 TIFF，尺寸与 ICC 不变；`chroma` 有效压制暗部彩噪且保留边缘结构 | `denoise-oss.test.js`, `studio.test.js` |
| **TC-402** | P0 | 开源 ONNX 引擎（`drunet` / `scunet_onnx`）推理与画质 QA | 已下载校验通过的 ONNX 模型 | 对高 ISO 样本运行 `drunet` / `scunet_onnx` | 成功产出 16 位降噪图；记录执行后端（如 `drunet(dml, σ=6)`）、暗部亮/彩噪下降及细节保留率（`retained`） | `denoise-oss.test.js`, 实拍 E2E |
| **TC-403** | P0 | Windows 桌面「本次会话仅用 CPU」开关（RC3） | Windows Electron 桌面运行环境 | 1. 在「模型与环境」开启「本次会话仅用 CPU」<br>2. 检查 `/state`、`/health`、侧栏及队列徽章<br>3. 启动 `drunet` 任务<br>4. 重复快速点击开关 | 1. `/state` 与 `/health` 透传 `onnxCpuSession: { supported: true, enabled: true }`<br>2. 侧栏与队列显示 CPU 模式状态徽章，按钮防连点无竞态<br>3. 原生 CPU 节点执行且不退回 WASM；重启应用后自动恢复默认 | `v20-desktop.test.js`, `onnx-session.test.js`, `onnx-isolation.test.js` |
| **TC-404** | P0 | DirectML 首块崩溃自动 CPU 重试与探针诊断 | 模拟 `ONNX_CHILD_CRASH` 于 `onnx_first_run_dml` 阶段 | 触发 ONNX 降噪任务并观察自动重试与 `scripts/probe-onnx.js` 输出 | 自动以同一模型在 CPU 上重试一次并标注恢复状态；探针区分 `ONNX_CHILD_CRASH` 与 `ONNX_CHILD_UNCLEAN_EXIT`，缺失阶段时正确回落 `diag.phase` | `onnx-session.test.js`, `onnx-probe.test.js` |
| **TC-405** | P1 | AI 主体识别（U²-NetP）与手动加/减选、全图轻度保留 | 已安装 `u2netp.onnx` | 1. 自动识别主体蒙版<br>2. 在蒙版上做加选/减选笔触（≤24 笔）并执行局部保护合成<br>3. 当主体置信度低时使用手动圈选或全图轻度细节保留 | 局部融合边缘平滑无硬边，保留 16 位精度；低置信度时给出明确提示与回退方案 | `subject.test.js`, `subject-recovery.test.js`, `adaptive.test.js` |
| **TC-406** | P1 | 2/4 宫格同步缩放平移与 `Shift + 单击` 自定义样区 QA | 照片存在 ≥2 个版本 | 切换 2 宫格 / 4 宫格，100%/200%/400% 拖拽平移，按 `Shift + 单击` 指定样区 | 各窗格同步位移，版本切换支持对称互换；`/qa` 实时重算该样区亮噪/彩噪/边缘与亮度变化告警 | `quad.test.js`, `studio.test.js` |
| **TC-407** | P1 | 可选外部 Z Process 引擎安全门禁 | 未启动或配置非本机 Z Process 地址 | 尝试指向外部主机或未白名单配方 | 明确拒绝外部地址与未登记配方；未连接时不阻塞内置与本地 ONNX 引擎 | `zprocess.test.js` |

### M5. 调色工作室、大师参考模仿与无损构图（v1.3 / v2.1）

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-501** | P0 | 8 位实时预览与 16 位全尺寸渲染像素一致性 | 已进入调色工作室 | 调整光线、4 区参数曲线、胶片褪色、分离色调与 8 分区 HSL（H/S/L）→ 生成 16 位候选 | 浏览器 8 位预览与 Worker 16 位 TIFF 输出影调与色彩一致，支持下载 16 位 TIFF | `v13-color.test.js`, `grade.test.js` |
| **TC-502** | P0 | 「导入参考作品」位置、色板提取与护栏（v2.1） | 准备 JPEG / PNG / WebP 参考图（≤32 MiB） | 1. 核对按钮位于预览下方 `.master-strip`（大师色调旁）<br>2. 导入参考图，拖动模仿强度滑块（10%–100%）<br>3. 切换「肤色保护」开关 | 本地即时提取 3 主色调色板、亮度/色温/饱和差与暗亮分离色调，自动开启高光防溢出与肤色护栏，不上传任何文件；支持一键撤销 | `agent-grade.test.js`, `v13-color.test.js`, 浏览器 E2E |
| **TC-503** | P1 | 大师预设、个人审美「按我的审美」与审美档案保存 | 已有本机历史已选定成片或 `profiles.json` | 试用 6 套大师灵感起点；点击「按我的审美」；保存新审美档案 | 均不覆盖原底图；`GET /taste` 按题材聚合个人习惯且响应中绝不泄露任何文件名或本地路径 | `v13-color.test.js`, `color.test.js` |
| **TC-504** | P1 | AI 主体 / 背景分区调色 | 当前照片已生成 U²-Net 主体蒙版 | 在调色工作室切换范围：全图 → 仅主体 → 仅背景 → 渲染 16 位版本 | 16 位输出仅改变对应蒙版区域，羽化过渡自然；若切至已裁切底图导致蒙版不可用时给出清晰提示并拦截 | `v13-color.test.js`, `cache-mask.test.js` |
| **TC-505** | P1 | 无损裁切与自动内接水平拉直 | 任意照片 | 设定水平拉直（`-15°..+15°`）与裁切比例（如 `3:2` / `16:9` / `1:1`），生成 16 位 TIFF | 预览显示三分线网格，16 位渲染输出四角无黑边，旋转插值无边缘伪影 | `v13-color.test.js` |

### M6. 一键精修、独立多轮评审、Antigravity ACP 看图与局部 RGB 高光保护（v2.1 / v2.2）

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-601** | P0 | 默认离线与外部调用逐次授权门禁 | 进入调色工作室 | 1. 检查主修/评审下拉默认值<br>2. 直接调用 `/grade-agent`（`consent: false` 或跨站 `Origin`）<br>3. 选外部模式点「一键精修」并在确认框点「取消」 | 1. 主修与评审默认均为 `local`（离线）<br>2. 非本机 `Origin` 或未确认请求一律 400 拒绝<br>3. 取消确认框时不发起任何 CLI 调用 | `agent-grade.test.js` |
| **TC-602** | P0 | 离线一键精修 3 轮有界评审、摘要与撤销/重做 | 进入调色工作室（默认 `local → local`, `3` 轮） | 1. 点击「一键精修」等待进度弹窗完成<br>2. 展开「查看逐轮评审」<br>3. 点击「撤销」再点击「重做」 | 1. 最多 3 轮，仅保留最优轮参数并入队生成 16 位候选，摘要理由反映胜出轮或最终评审结论（非被否决的首轮理由）<br>2. 历史为空时不渲染空 `<details>`<br>3. 撤销后 `.review-result` 隐藏且滑块还原；重做后完整恢复 | `agent-grade.test.js`, 浏览器 E2E |
| **TC-603** | P0 | 局部 RGB 高光保护与防曝光叠加护栏 | 含小面积高亮灯牌/逆光亮斑的夜景图，或已套用高亮参考图（`exposure ≥ 50`） | 1. 触发高幅度增亮提案，观察 `highlightRisk` 检测<br>2. 在 `exposure = +85` 或 `whitePct ≥ 1%` 基础上执行本地一键精修 | 1. 跨 16px 格网边界也能检出小面积 R/G/B 单通道截断，评审前自动减半幅度（最多 4 次）且不浪费外部推理<br>2. 已高曝光或高光溢出时不继续激进叠加曝光，自动压回高光 | `agy-vision.test.js`, `agent-grade.test.js` |
| **TC-604** | P0 | 后台轮询刷新不丢弃进行中的精修结果 | 后台有其他任务排队完成，同时在调色页点击「一键精修」 | 精修进度 `<dialog>` 打开期间触发 `/state` 轮询更新 | `isUserInteracting()` 识别打开中的弹窗并推迟重绘；即使同帧发生重绘，精修完成后仍按同帧同草稿准确应用结果并入队 16 位候选，不静默丢弃 | `agent-grade.test.js` |
| **TC-605** | P0 | Antigravity ACP 看图模式（`agyVision`）安全隔离与实机握手 | 本机已安装 `agy` CLI（或测试 stub） | 1. 选「推荐组合」（`agyVision → codex`）或「互换」<br>2. 点击「检测」验证 ACP 图像能力<br>3. 校验未传图、触发 `tool_call`、跨会话 chunk、超时与中止行为 | 1. 仅在 `plan` 模式下以零工具/零客户端能力调用，传输去除 EXIF 且最长边 ≤640px 的重编码 JPEG（评审为左右并排对比图）<br>2. 缺图、不支持看图、请求工具调用或响应不完整时直接报错，**绝不静默降级为统计模式** | `agy-vision.test.js`, 实机握手验证 |
| **TC-606** | P0 | Antigravity 统计模式（`agy`）零传图保证与实机推理 | 本机 `agy.exe` 已登录 | 1. 尝试在 `provider: 'agy'` 请求中夹带 `image` 或 `incumbent.image`<br>2. 传入合法统计 JSON 执行提案与评审 | 1. 夹带图像直接 400 拒绝（`Statistics only`）<br>2. 仅基于题材和统计返回合法 JSON，增量严格受 `-35..35` 与白名单字段约束，错误响应释放并发锁 | `agent-grade.test.js`, 实机 CLI 实测 |
| **TC-607** | P1 | Windows `.cmd` CLI 包装脚本安全解析（无 Shell 注入） | Windows 环境，PATH 或 `SHIBARAW_*_BIN` 指向 npm/pnpm `.cmd` shim | 1. 解析标准 npm `%dp0%\node_modules\...\codex.js` 与 `%~dp0vendor\agy.exe` shim<br>2. 传入含 `..` 路径逃逸或非 shim 批处理脚本 | 1. 跳过 `node.exe` 并无 shell 直接调用目标脚本（Electron 桌面自动透传 `ELECTRON_RUN_AS_NODE=1`）或内置 `.exe`<br>2. 非法路径逃逸或任意批处理直接拒绝 | `agent-grade.test.js` |

### M7. 本机分题材 A/B 个人审美偏好（v2.4 预览）

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-701** | P0 | A/B 偏好记录仅保存有差异的控制项（含 0 值） | 全图调色对比两个版本（如手动草稿 vs 精修轮次） | 记录一次胜出选择（含某滑块胜出值为 `0`、另含裁切参数或越界非法值） | 仅保存有差异的色彩/光影控制项（保留 `0` 值），自动过滤裁切参数；非法题材/小数/越界/未知字段直接抛错拒绝 | `preference.test.js` |
| **TC-702** | P0 | 偏好持久化、逐帧替换、独立于交付与逐片撤回 | 已有项目与待修帧 | 1. `setPreference` 投票并更换题材再投<br>2. 检查 `/taste`、原选定版本与任务队列<br>3. 将帧标为 `skip` 后再改回 `hold`<br>4. 执行 `clearPreference` 并重启 `Book` | 1. 仅替换当前帧偏好，不改动 `choice`、`mark` 或队列<br>2. `/taste` 汇总不含任何文件名/路径隐私<br>3. `skip` 帧自动退出统计且禁止投票；恢复后重新计入<br>4. 撤回后永久清除，重启不回魂 | `preference.test.js` |
| **TC-703** | P1 | 分题材稀疏中位数隔离与安全步幅上限 | 跨多项目记录不同题材（`general` / `portrait`）偏好 | 查询 `general` 摘要并调用 `personalize()` 与 `closestLook()` | 不同题材严格隔离；极端样本被中位数抑制，单次调整有安全步幅上限，未投票控件与裁切保持原值 | `preference.test.js` |
| **TC-704** | P1 | 未采用轮次对比、构图锁定与跨底图丢弃 | 完成含未采用轮次的精修 | 生成 `comparisonOptions`，切换裁切比例或切换降噪底图 | 对比列表包含原图与各去重轮次，统一保持当前裁切构图；切换不同底图时自动丢弃不相关候选 | `preference.test.js` |
| **TC-705** | P0 | 一键精修按需个性化不可绕过高光/暗部 RGB 保护 | 存在偏激进的个人偏好目标或高/低光极值样本 | 1. 不启用偏好跑 `optimize()`<br>2. 启用偏好并调节 `0–100%` 强度，分别跑高光溢出、暗部死黑（`shadowRisk`）与安全渲染 | 默认不强制套用；启用后若触发局部 RGB 高光或暗部死黑保护则优先质量否决（不可绕过），安全时按设定强度在逐轮评审中生效 | `preference.test.js`, `preference-rounds.test.js` |
| **TC-706** | P1 | 偏好弹窗防 XSS 与逐轮评审单位一致性（v2.4 alpha.2） | 含自定义方案名/题材名及多轮曝光/拉直/色相调整 | 1. 打开 A/B 偏好对比弹窗检查标签渲染<br>2. 展开逐轮评审 `<details>` 核对控件值 | 1. 题材与方案名均以 DOM `textContent` 渲染，不执行 HTML 注入<br>2. 逐轮参数按滑块口径显示（`+0.15 EV`、`°`、`%`、`aspectOrig`）并保留原始 `<data value>` | `preference-rounds.test.js` |
| **TC-707** | P0 | 多对象圈选、多条要求与 16 位局部成片（v2.4 Beta） | 调色工作室开启「多对象局部」模式 | 1. 框选/套索建多个对象（含同对象多块选区与 `adjust`/`preserve`/`lock`/`check` 多条要求），校验兼容 `shibaraw-region-notes-demo/1` 导入导出<br>2. 为可调对象设明确参数并叠加重叠 `lock` 对象，触发 16 位全尺寸渲染<br>3. 执行 `clearRegions` 撤回并核对 XMP 旁车预检 | 1. 输出无损 16 位 RGB TIFF（保留 ICC），8 位与 16 位渲染像素误差 MAE < 1/255<br>2. **锁定区域像素 100% 零偏移（`maxAbsDiff === 0`）**，`preserve` 限制极端幅度，`check` 不改像素仅报统计<br>3. 标注可持久化与撤回，局部参数绝不误写为全图 XMP，跨帧 `gradeBatch` 被拒绝 | `regions-v24.test.js`, 实拍 24MP 16 位验证 |
| **TC-708** | P0 | 点选对象、缺模型降级与画笔蒙版修正（v2.5） | 含清晰边界物体与低对比平滑区域的样本 | 1. 无 `u2netp` 模型与有 `u2netp` 先验下分别调用 `POST /region-segment`<br>2. 触发 `SUBJECT_UNCERTAIN` 或低反差区域溢出<br>3. 使用加选/减选笔触修正误选并生成 16 位输出 | 1. 缺模型时纯本地边缘感知点选可用，有模型时自动融合主体先验<br>2. 不确定或低反差溢出时标记 `lowConfidence: true, autoApply: false` 并提示画笔修正或手绘<br>3. 加/减选笔触精准修正 16 位输出且禁止清空最后一个有效蒙版 | `regions-v25.test.js`, `regions-ui.test.js` |
| **TC-709** | P0 | 本地模型辅助理解标注与低置信/冲突硬门禁（v2.5） | 含清晰要求、模糊要求、`lock+adjust` 冲突及低置信点选蒙版的对象集 | 1. 调用 `POST /region-assist` 执行本地标注理解<br>2. 尝试点击「应用高置信建议」与强制应用锁定/低置信项<br>3. 校验 `SHIBARAW_LOCAL_VISION_URL` 非回环地址拦截与回环模拟视觉推理 | 1. 清晰要求产出带 ROI 统计与逐条 `trace` 的高置信建议；高光溢出区自动改用阴影提亮<br>2. 模糊要求、冲突或低置信蒙版一律 `lowConfidence: true, autoApply: false`，**绝不自动执行**<br>3. 非 `127.0.0.1/localhost` 视觉端点直接拒绝；即使接入本地视觉模型也无法绕过 `lock` | `regions-v25.test.js`, `regions-ui.test.js` |
| **TC-710** | P1 | 局部对象 UI XSS 防护、中英文对等与同源隔离（v2.5） | Studio 服务运行中 | 1. 向对象名/要求文本/原因注入 HTML 标签<br>2. 检查中英文 100% 键对等与跨站 `POST /region-segment` | 1. 所有文本完整 HTML 转义，锁定对象不暴露滑块，低置信卡片渲染门禁提示<br>2. `zh`/`en` 字典零缺键，跨站或缺失 `X-Studio: local` 请求 400 拒绝 | `regions-ui.test.js`, `regions-v25.test.js` |
| **TC-711** | P0 | 按对象 AI 主修评审、逐条要求可追溯与故障隔离（v2.6） | 含 4 个对象（正常可调、`lock`、冲突/外部 CLI 报错、后续正常可调） | 1. 调用 `POST /region-grade-agent`（本地与模拟外部 `agy`/`codex`）<br>2. 独立执行「预览建议」「接受对象 1」「拒绝对象 4」「撤回还原」「重做对象 1」并渲染 16 位 TIFF | 1. 每条要求生成可追溯 `noteTrace`（状态/归因参数/ROI 证据），单对象外部像素漂移 `outsideMaxDiff === 0`<br>2. 对象 3 冲突或外部 CLI 失败完全隔离（`status: 'failed'`），不阻断、不污染对象 1/2/4；`lock` 从不触发外部调用，`agy` 零传图<br>3. 接受/拒绝/撤回/重做严格仅改动目标对象，16 位成片中未接受与锁定区保持 0 偏移 | `regions-v26.test.js` |
| **TC-712** | P0 | 底图权威绑定、共享 JSON 脱敏与导入预检门禁（v2.6.1） | 已有底图与 `shibaraw-region-notes/1`、`-demo/1` 及 `shibaraw-region-draft/1` 测试 JSON | 1. 导出共享 JSON 校验不含路径/`binding`/`baseSha256`/`draftRev`/`previous`<br>2. 导入同尺寸异图（SHA-256 不同）、方向翻转、几何变化与旧版无身份 JSON<br>3. 测试取消、替换、合并副本（11+1 与 12+1 超限）及弹窗期间刷新变更 | 1. 服务端 `/region-binding` 与动作端点取消无效 `version` 自动回退，拒绝 `expectedBaseSha256` 不一致<br>2. `mismatch` 硬阻断替换/合并/保存/恢复，`unverified` 未勾选对齐确认前禁用执行，取消零副作用，12+1 整体拒收<br>3. 弹窗确认前若状态变化要求重新预检，导出尺寸优先使用 `binding.canvas` | `regions-safety.test.js`, `regions-safety-ui.test.js` |
| **TC-713** | P0 | 修订快照、乱序/过期异步响应隔离与防切图串写（v2.6.1） | 多对象待审，模拟异步 `/region-segment`、`/region-assist`、`/region-grade-agent` | 1. 请求途中修改对象 1、改裁切滑杆、撤销/重做、删除重建同编号、改锁定区或切换照片<br>2. 验证乱序返回与双击后 `staleHistory` 与兄弟对象<br>3. 尝试预览/接受/撤回过期评审及重做过期评审 | 1. 切图或底图变更后异步回调绝不写入另一张照片草稿或 `localStorage`<br>2. 过期结果仅入有界 `staleHistory`（不可预览/接受/撤回），未变兄弟对象保持 `pending` 可用，撤销/重做递增修订号不回退<br>3. 过期评审重做从当前对象参数起调，不复用旧 `beforeParams`；缺失快照默认拒绝 | `regions-safety.test.js`, `regions-safety-ui.test.js` |
| **TC-714** | P0 | 草稿并发冲突、单层 `previous` 恢复、写入回滚与未知版本只读（v2.6.1） | 含 `shibaraw-region-draft/1` 与模拟未知 `shibaraw-region-draft/9` | 1. 使用过期 `expectedDraftRev` 保存<br>2. 执行 `clearRegions` 后重启并 `restoreRegions`<br>3. 模拟保存失败与保存途中继续修改参数<br>4. 加载未知新版 schema 并尝试从 UI 修改或恢复旧版本 | 1. `DRAFT_REV_CONFLICT` 拒绝覆写并保留 `unsaved`<br>2. 清空保留空草稿与单层 `previous`（不复活旧版本区域），恢复可逆；写入失败回滚内存状态<br>3. 保存期间并发修改继续保持 `unsaved`，`grade` 提交与保存一致的冻结快照<br>4. 未知新版 schema 全链路只读保护且不丢弃数据，服务器草稿始终优先于 `localStorage` | `regions-safety.test.js`, `regions-safety-ui.test.js`, `regions-v24.test.js` |
| **TC-715** | P0 | 真实模型测试自然退出与 HTTP 清理完整性（v2.6.1） | Windows 本机已安装 `drunet` 与 `scunet_onnx` | 连续 3 轮执行 `node --test test/denoise-oss.test.js`（45s 硬超时监控） | 全部 POST 响应体完整消费并等待 `server.close()` / `server.closeAllConnections()`；零 `process.exit()` / `--test-force-exit` / 新增跳过；连续 3 轮 DML/DML 自然退出（退出码 0，残留进程 0） | `denoise-oss.test.js` |
| **TC-716** | P1 | 安全模块打包与 `/region-binding` 路由校验（v2.6.1） | 桌面包自检或 `npm run doctor` | 检查 `scripts/check-desktop-package.js` 及 `i18n` 中英文全量键对等 | 校验 `studio/ui/region-safety.js` 存在性、`GET /region-safety.js`（200 + JS MIME）、`GET /region-binding`（400 JSON 错误拦截无效参数）与 `zh`/`en` 902/902 全对等 | `scripts/check-desktop-package.js`, `regions-safety-ui.test.js` |
| **TC-717** | P0 | 四场景局部降噪、细节保护与 16 位锁定零偏移（v2.7） | 合成阴天飞机、羽毛纹理、逆光树林、夜景点光源四类场景 | 运行 `applyRegionDetailEdits`（紧边界 vs 全图参考）并经 `Book → Worker` 生成 16 位 TIFF | 1. 机身暗部彩噪下降、羽毛与逆光边缘保留、夜景点光源不被误抹<br>2. 16 位锁定区与无调整区均保持 **`maxAbsDiff === 0`**，紧边界与全图结果逐像素一致<br>3. `mode: 'off'` 强制归零不改动像素 | `regions-v27-core.test.js`, `regions-v27-http.test.js` |
| **TC-718** | P0 | 重叠热区、`lock` 优先与防双叠加（v2.7） | 两个重叠可调对象（`priority` / `blend` 含羽化边界）及重叠 `lock` 对象 | 调用 `detectRegionOverlaps` 与 `applyRegionDetailEdits` | `lock` 始终覆盖调整且零偏移；`priority` 按 `(overlapOrder, id)` 可复现独占；两份相同羽化蒙版 `blend` 使用最大覆盖率单次混合，绝不放大降噪或叠加两次锐化 | `regions-v27-core.test.js`, `regions-v27-http.test.js` |
| **TC-719** | P1 | 平坦/细节样区 QA、样本不足、清晰度提示与画质否决（v2.7） | 含样本不足小区域、运动模糊、过锐光晕、软焦及已降噪底图 | 调用 `measureRegionDetailQa` 与 `POST /region-detail-analyze` | 样本不足标 `insufficient`（不填假零值）；准确提示 `possible_motion_blur`/`possible_oversharpen`/`possible_softness` 与 `alreadyDenoised`；边缘保留 `<88%` 时建议否决并可一键关停；异步晚到响应按序号与快照丢弃 | `regions-v27-core.test.js`, `regions-v27-http.test.js` |
| **TC-720** | P0 | `v2.7` 路由安全校验、模型缺失优雅回退与打包冒烟 | Studio 服务运行中，请求非法引擎/跨站/缺失可选 AI 模型 | 1. 跨站或传非法 `detailEngine` / 无效 `version` 调用 `POST /region-detail-analyze`<br>2. 请求未安装模型执行分析与渲染<br>3. 核查 `check-desktop-package.js` 与 `i18n` 对等 | 1. 非法引擎/版本/跨站全部 400 拒绝<br>2. 未装模型时优雅回退本地 `chroma` 并显式标明代理分析/回退来源，不改动原片与 FINE JPEG<br>3. 校验 `region-detail.js`、`adaptive.js`、`edge-lift.js`、`/region-detail-analyze` 200/400 与 `zh`/`en` 948/948 对等 | `regions-v27-http.test.js`, `scripts/check-desktop-package.js` |
| **TC-721** | P0 | 脱敏连拍模板校验与隐私边界（v2.8） | 已确认样片局部对象（含自由文字备注与锁定区） | 调用 `POST /region-burst-template` 与 `normalizeRegionTemplate` | 默认剥离绝对坐标/`polygons`/`flatSample`/`detailSample`/自由备注/路径/`baseSha256`/`binding`；拒绝未知 schema、生成式字段及非法参数；锁定区参数保持空对象 | `regions-v28-burst-core.test.js`, `regions-v28-burst-http.test.js` |
| **TC-722** | P0 | 连拍序列重定位五场景与丢锁/遮挡硬拦截（v2.8） | 含移动、缩放（0.65×/1.35×）、双相似目标/交叉、遮挡、异图混入、空画面、锁定区丢失的序列 | 运行 `planBurstReuse` 并检查三栏分类与 `canApplyFrameAuto` | 移动与缩放帧 `matched` 并重新发现目标几何（非复制锚点）；双相似/交叉/遮挡落入 `review`；异图/空画面/丢锁落入 `unmatched` 且暂停自动动作，绝不计入成功 | `regions-v28-burst-core.test.js`, `regions-v28-burst-http.test.js` |
| **TC-723** | P0 | 3 图试跑门禁、幂等续跑、单帧纠错与整批撤回（v2.8） | 已生成三栏连拍复用方案的 9 帧序列 | 1. 未确认试跑直接调 `remaining`<br>2. 执行 `pilot`（最多 3 张）→ `confirmPilot` → `remaining`<br>3. 重启 `Book` 重复执行 `remaining`<br>4. 单帧纠错与模拟人工改动后整批 `rollback` | 1. 未确认试跑前 `remaining` 400 拒绝<br>2. 仅 4 张 `matched` 帧被应用且锁定区 16 位 `maxAbsDiff === 0`，错配/丢锁帧零写入<br>3. 重启续跑零重复任务<br>4. 单帧纠错不污染其他帧，整批撤回保护人工后续改动并上报冲突数，原片 SHA-256 零变动 | `regions-v28-burst-http.test.js` |
| **TC-724** | P1 | `v2.8` 三栏联系表弹窗防 XSS、双语对等与打包冒烟 | Studio 服务运行中 | 注入 HTML 到模板名/文件名/错误信息，检查 `zh`/`en` 键对等与 `check-desktop-package.js` | 所有文本与 SVG 属性完整转义，锁定多边形虚线展示，`remaining` 按钮受试跑确认门禁禁用，`zh`/`en` 996/996 全对等，`region-burst.js` 与 `region-burst-panel.js` 200 JS MIME 且 `/region-burst-plan`、`/region-burst-template`、`/region-burst-apply` 400 拦截非法请求 | `regions-v28-burst-http.test.js`, `scripts/check-desktop-package.js` |
| **TC-725** | P0 | Photoshop 每对象分层账本、16 位蒙版与安全 JSX 交接包（v2.9） | 已渲染含调整/保留/降噪/锁定/只检对象的 16 位 TIFF | 调用 `GET /region-handoff-plan`、`POST /region-handoff-ps`（`launch: false`）与 `buildRegionLayersJsx` | 区分 `adjustment_layer`/`rendered_layer`/`locked_layer`/`check_only`，锁定层 `immutable: true`；生成匹配尺寸的 16 位 RGBA 蒙版 PNG、安全转义的 16 位/sRGB JSX 与 SHA-256 清单，零路径/备注泄漏 | `regions-v29-handoff.test.js` |
| **TC-726** | P0 | Lightroom 全局 XMP 纯净性与独立 16 位 TIFF 说明（v2.9） | 含局部调色/降噪/锁定对象的帧 | 调用 `planLightroomSync` 与 `exportSidecarBundle`（`includeRegionTiffs: true`） | `.xmp` 仅写全局参数，绝不写入任何局部调色/曲线/降噪字段；逐对象列明 `transferable`/`nonTransferable`；按需复制并校验独立 16 位 TIFF 与隐私脱敏 `README-handoff.txt` | `regions-v29-handoff.test.js`, `v14-adobe.test.js` |
| **TC-727** | P0 | 脱敏交付归档与四项可恢复场景（v2.9） | 完整局部修图项目 | 1. 导出 `shibaraw-region-archive/1` 检查排除列表<br>2. 迁至新目录复验<br>3. 损坏一张蒙版 PNG 复验<br>4. 测试未启用 PS 插件（`PS_DISABLED`）与 `AbortSignal` 取消交接（`PS_CANCELLED`） | 1. 严格排除标注文字、源路径、提示词、模型日志与 `previousDraft`<br>2. 迁目录后复验 100% 通过<br>3. 损坏蒙版精准上报 `corruptMasks`/`hashMismatches` 不崩溃<br>4. 缺插件与取消交接均结构化返回错误且原片/草稿零改动 | `regions-v29-handoff.test.js` |
| **TC-728** | P1 | `v2.9` 交接弹窗防 XSS、双语对等与打包冒烟 | Studio 服务运行中 | 注入 HTML 到图层名/对象名/错误字段，核查 `zh`/`en` 1035/1035 与 `check-desktop-package.js` | 全部字段 HTML 转义、`psLaunch` 在未启用插件时禁用、脱敏/校验计数准确，`zh`/`en` 1037/1037 全对等，`region-handoff-panel.js` 200 JS MIME 且 `/region-handoff-plan`、`/region-handoff-verify` 400 拦截非法请求 | `regions-v29-handoff.test.js`, `scripts/check-desktop-package.js` |

### M8. Lightroom XMP、Photoshop 协作、批处理流水线与专业批次交付（v0.9 / v1.4 / v1.5）

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-801** | P0 | Lightroom `.xmp` 结构校验、预检防篡改与隔离回写包 | 已调色照片，模拟已有 `.xmp` 含无关 LR 元数据及坏 XML/DTD | 1. 预览 `sidecar-plan` 差异、冲突与 `planDigest`<br>2. 预检后修改原片/选定版本/旁车字节，尝试沿用旧 `planDigest` 导出<br>3. 开启 `skipUnmergeable` 跳过不可合并坏旁车并绑定新 `planDigest` 导出；测试全坏样本 | 1. 无损合并保留无关 LR 字段，坏旁车（空文件/DTD/CDATA/超长/标签不匹配）不静默视作缺失<br>2. 预检后任意字节变化一律拒导出且不建目录<br>3. `skipUnmergeable` 安全跳过坏旁车并输出 `sourceSha256`/`versionSha256`，全坏样本直接阻止导出，绝不触碰原片目录 | `v14-adobe.test.js`, `xmp-review.test.js`, `profile-xmp.test.js`, `review-fixes.test.js` |
| **TC-802** | P1 | Photoshop 16 位分层交接与回流校验 | 开启 `RETOUCH_PHOTOSHOP=1`（按需） | 生成分层工程（含主体蒙版与混合比例）→ 模拟 PS 导出回流 TIFF | 仅在 opt-in 下开放，不向前端泄露原片绝对路径，记录 SHA-256 来源并校验回流位深与尺寸 | `v14-adobe.test.js`, `v1-features.test.js`, `ps-return.test.js`, `ps-retry.test.js` |
| **TC-803** | P1 | 自动化批处理流水线预设与异常复核队列 | 含多张不同曝光/清晰度照片的项目 | 选择内置或自定义流水线，先执行 `workflow-plan` 预演再运行 | 保留人工已有选片标记，按序入队降噪/调色，自动标记异常帧供人工复核 | `v15-pipeline.test.js`, `workflow.test.js` |
| **TC-804** | P1 | 多机位 / 同组一致性对齐 | 同组多张存在曝光/色温差异的照片 | 选定锚点帧，预览 `consistency-plan` 并应用 `applyConsistency` | 锚点零漂移，其余帧按强度对齐曝光/白平衡且触发高光保护，重复应用不叠加错乱 | `v15-pipeline.test.js`, `review-fixes.test.js` |
| **TC-805** | P0 | 专业批次交付、品牌边框、水印与防篡改校验 | 已导出待交付选片 | 配置尺寸、20 品牌边框、自定义相机文案及 PNG/SVG 水印（校验 SVG 安全性）→ 交付并验证 | 正确旋转像素后剥离 EXIF 方向，无阴影黑边光晕；输出匿名编号 sRGB 成片与 SHA-256 清单；途中改选片或删水印时阻断发布避免静默错发 | `delivery.test.js`, `batch-recovery.test.js` |

### M9. 独立桌面客户端、离线更新、MCP 协作与安全边界（v1.0 / v2.0）

| 编号 | 级别 | 场景名称 | 前置条件 | 操作步骤 | 预期结果 | 自动化覆盖 |
| --- | --- | --- | --- | --- | --- | --- |
| **TC-901** | P0 | Windows / macOS 桌面解包完整性自检 | 完成 `desktop` 解包构建或 macOS DMG 构建 | Windows 执行 `check-desktop-package.js`；macOS 执行 `check-macos-bundle.sh` 与 `hdiutil verify` | 校验版本一致、全部关键文件（含 `studio/agent-grade.js`、`studio/agy-vision.js`、`studio/region-segment.js`、`studio/region-assist.js`、`studio/region-agent.js`、`studio/region-burst.js`、`studio/region-handoff.js`、`studio/ui/assistant.js`、`studio/ui/preference.js`、`studio/ui/regions.js`、`studio/ui/region-safety.js`、`studio/ui/region-detail.js`、`studio/ui/region-burst.js`、`studio/ui/region-burst-panel.js`、`studio/ui/region-handoff-panel.js`、`studio/ui/region-editor.js`、`studio/ui/region-review.js`、`studio/adaptive.js`、`studio/edge-lift.js`、`studio/xmp-structure.js`、`denoise/onnx-phases.js`）及 `sharp` / `onnxruntime-node` / `onnxruntime-web` 打包就绪，`/models`、`/app.js`、`/source.js`、`/cull-preview.js`、`/assistant.js`、`/preference.js`、`/regions.js`、`/region-safety.js`、`/region-detail.js`、`/region-burst.js`、`/region-burst-panel.js`、`/region-handoff-panel.js`、`/adaptive.js`、`/edge-lift.js`、`/region-editor.js`、`/region-review.js`、`/shibaraw.svg` 均返回 200，`/region-binding` 返回 400 JSON 拦截无效参数，`POST /region-detail-analyze` 返回 400/200，`POST /region-burst-plan`、`/region-burst-template`、`/region-burst-apply` 返回 400 拦截非法请求，`GET /region-handoff-plan`、`POST /region-handoff-verify` 返回 400 拦截非法参数 | `scripts/check-desktop-package.js`, `scripts/check-macos-bundle.sh`, CI |
| **TC-902** | P0 | 离线优先更新器与发包清单校验 | 离线更新清单与安装包产物 | 校验合法清单、HTTP 降级链接、版本回退、篡改哈希与回滚快照 | 强制 HTTPS 与 SHA-256 校验，拒绝 HTTP 和降级安装；发包清单生成器离线逐字节可复现 | `v20-desktop.test.js`, `offline-check.test.js`, `prepare-desktop-release.test.js`, `rc-channel.test.js` |
| **TC-903** | P0 | 本地 HTTP 同源与防跨站保护 | Studio 服务运行中 | 使用非 `127.0.0.1:<port>` 的 `Host`、`Origin`、`Sec-Fetch-Site: cross-site` 或缺少 `X-Studio: local` 发起 POST | 全部被立即拒绝（`Local requests only` / `Invalid local action`），无法越权触发本地动作 | `studio.test.js`, `agent-grade.test.js` |
| **TC-904** | P1 | MCP Stdio 与 Studio Bridge 鉴权隔离 | 启动 MCP 服务与可选 `--agent` Bridge | 1. 未开启 Bridge 或过期 token 调用 `/agent`<br>2. 合法会话查询选片/样区 QA/旁车计划<br>3. 传入非法路径遍历或未注册引擎名 | 1. 拒绝未授权或过期会话<br>2. 仅在预期 `rev` 与已选帧上生效<br>3. 严格拒绝路径遍历、外部可执行文件与任意字符串引擎名 | `studio-roundtrip.test.js`, `bridge.test.js` |

---

## 4. 发布前回归检查清单（Release Gate）

### A. 每次 PR 合并前（必选）
- [ ] 本地运行 `npm test` 全量通过（0 失败）。
- [ ] GitHub Actions 跨平台矩阵通过：`ubuntu-latest` (Node 22/24)、`windows-latest` (Node 22/24 + Electron 解包与 `check-desktop-package.js`)、`macos-latest` (Node 24 + 原生构建与 DMG 校验)。
- [ ] 若新增 Studio 前端模块或后端路由，同步更新 `scripts/check-desktop-package.js` 校验项。
- [ ] 检查 `git diff` 无私人路径、原片文件名、临时日志或未忽略测试产物。

### B. RC / 正式版本发布前（必选）
- [ ] **合成 12 帧浏览器 E2E**：覆盖选片 → 降噪 → 调色 → 参考图导入 → 一键精修（含 3 轮评审与撤销/重做）→ 导出与交付；0 控制台报错、0 HTTP ≥ 400、中英文零横向溢出。
- [ ] **实拍 RAW 只读副本全链路**：至少包含 1 组连拍 + 1 张高 ISO 夜景（如 Nikon Zf `NEF HE`）+ 1 张参考 `JPG`；核验自动桥接解码、GPU/CPU 降噪、16 位调色、`/qa`、SHA-256 导出清单与 XMP 旁车无冲突。
- [ ] **源盘完整性复核**：测试前后所有样本原文件大小、`mtime`、SHA-256 100% 一致，源目录新增 `.xmp` 为 0。
- [ ] **安装包与升级/回滚验收**：Windows 安装包升级、便携版运行、回滚与卸载；macOS 实机 GUI / 签名公证（发正式版前）。

---

## 5. 测试记录模板（用于本地验收留档）

```markdown
### 验收日期：YYYY-MM-DD · 分支 / 提交：<branch> (<sha>)
- 环境：OS / Node 版本 / GPU / 模型状态（u2netp / drunet / scunet_onnx）
- 自动化：`npm test` → ___ 通过 / ___ 失败 / ___ 跳过
- 桌面自检：`check-desktop-package.js` / `check-macos-bundle.sh` → 通过 / 不适用
- 浏览器 E2E：合成样例（__/9）、实拍副本（__/6）、控制台错误 0、HTTP ≥ 400 为 0
- 实拍原片完整性：样本数 ___，测试前后 SHA-256 & mtime 100% 一致，源目录新增 XMP = 0
- 遗留观察 / 问题：...
```
