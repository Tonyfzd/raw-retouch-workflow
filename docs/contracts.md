# ShibaRAW v1.0 Public Contracts (Interface Freeze Candidate)

本文件记录 ShibaRAW 面向 `v1.0.0` 的公开接口与数据契约，作为后续小版本兼容演进的稳定基线。

## 1. MCP Server (`agent/server.js`)

- **传输协议**：标准 MCP `stdio`，不开放网络监听；默认通过环境变量按需启用可选能力。
- **已冻结 14 个工具**：
  - 通用与本地文件工具（`RETOUCH_ROOT` 沙箱相对路径约束）：`get_grade`、`raw_contact_sheet`、`develop_raw`、`make_contact_sheet`、`read_selection`、`prepare_tiff`、`compare_photos`
  - Z Process 可选工具（`RETOUCH_ZPROCESS=1`）：`zprocess_check`、`zprocess_tiff`
  - Windows Photoshop 可选工具（`win32` + `RETOUCH_PHOTOSHOP=1`）：`finish_photoshop`
  - ShibaRAW Studio 协作工具（`RETOUCH_STUDIO=1` + `studio/server.js --agent`）：`studio_projects`、`studio_selection`、`studio_qa`、`studio_trial`
- **提示词**：`retouch_start`（按客户端返回操作指南）。
- **并发与安全**：只读工具与写任务锁分离；`studio_trial` 强校验 `edit` 选片与 `expectedRevision`，永不自动更改选片或导出。

## 2. Studio 本地数据格式

| 文件 | Schema 版本 | 原子写入与备份 | 关键约定 |
| --- | --- | --- | --- |
| `work/studio/studio.json` | `schema: 2` | `.tmp` 原子替换 + `.bak` | 记录项目、帧元信息、版本 QA、任务队列与交付批次；不向前端/MCP 泄露原片绝对路径 |
| `work/studio/profiles.json` | `schema: 1` | `.tmp` 原子替换 + `.bak` | 摄影师个人审美档案（调色参数、底图偏好、题材与 QA 提示） |
| `work/studio/watermarks/watermarks.json` | `schema: 1` | `.tmp` 原子替换 + `.bak` | 本地透明 PNG / 安全 SVG 标识索引，按 UUID 寻址并校验 SHA-256 |
| `work/studio/agent-session.json` | 临时会话 | `0600` 原子写入 | 仅 `--agent` 模式存在，含本机随机端口与 UUID token，关闭服务自动清理 |

## 3. 社区配方与 XMP 交换

- **社区配方**：`ShibaRAW-recipe` v2（向下兼容 v1），纯 JSON 数据，Zod 严格白名单校验，禁止可执行字段、外链与路径穿越。
- **Lightroom `.xmp`**：`studio/ui/xmp.js` 与 `src/xmp.js` 提供无第三方 XML 依赖的双向转换，拒绝 `<!DOCTYPE` / `<!ENTITY`，覆盖全局基础影调与 8 色域饱和度。

## 4. 专业批次交付清单 (`manifest.json`, `version: 1`)

- 匿名四位序号（`0001.jpg` 起），按规格分目录（`full`、`3840`、`2048`、`1080`）。
- 每张输出必须通过 100% 校验：JPEG 可解码、尺寸精确匹配（仅缩小不放大）、嵌入 sRGB ICC、剥离 EXIF/XMP/IPTC、文件 SHA-256 匹配。
- 清单严格脱敏：不含本机绝对路径、不含原文件名、不含水印源文件名；如启用水印仅记录 `{ position, scale, opacity, sha256 }`。

## 5. 引擎适配器契约 (`studio/engines.js`)

每个适配器须满足：
- `{ id, provider, available(ctx), run({ input, dir, model }) -> Promise<{ file, warnings }> }`
- 输出必须与输入同分辨率、16 位 `rgb16`、3 通道、单页且嵌入 sRGB ICC 配置文件。
- 禁止从社区配方或外部数据动态加载可执行路径或脚本。

## 6. Studio 本机 HTTP API (`127.0.0.1:4317`)

- 所有写操作 (`POST /action`, `POST /file`, `POST /watermark`, `POST /recover`, `POST /agent`) 均强制校验 `Host`、`Origin` 与 `X-Studio: local`（`/agent` 额外校验 `X-Studio-Session`）。
- 关键只读接口：`GET /ping`、`GET /state`、`GET /health`、`GET /cache`、`GET /profiles`、`GET /selection`、`GET /inventory`、`GET /qa`、`GET /photo`、`GET /delivery-preview`。
