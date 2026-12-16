# 本地 AI Agent 接入

**简体中文** · [English](agents.en.md)

项目提供一个运行在本机的 stdio MCP 服务和 [项目技能](../.agents/skills/raw-retouch/SKILL.md)。外部 Lightroom MCP 负责 RAW 和目录操作。Photoshop 可直接通过本项目的固定脚本连接，无需另装 Photoshop MCP。

第一次接入推荐使用[多客户端快速部署](deploy.md)与[提示词库](prompts.md)。以下脚本保留原有双文件接口。

## 生成本机配置

在项目根目录运行 `npm ci` 后，执行 `node agent/configure.js`。脚本按实际路径生成以下文件，不改客户端已有配置。重复执行会更新这两份生成文件。

| 客户端 | 生成文件 | 使用方式 |
| --- | --- | --- |
| Codex | `work/config/config.toml` | 将所需的 mcp_servers 小节合并到受信任项目的 .codex/config.toml |
| Antigravity 或兼容客户端 | `work/config/mcp_config.json` | 将所需条目并入客户端现有的 mcpServers 对象 |

也可参考 [TOML](../agent/config.example.toml) 和 [JSON](../agent/mcp_config.example.json) 手工配置。不要重复注册已经存在的 lightroom 服务。重新加载客户端后查看工具列表。若未自动发现技能，指示 Agent 读取项目里的 SKILL.md。

以下示例同时接入本机已经安装的 Lightroom 桥、照片模型和 Photoshop。请按本机路径修改，只开启需要的功能。

```powershell
$env:RETOUCH_MODEL = 'C:\Tools\waifu2x\waifu2x-ncnn-vulkan.exe'
$env:RETOUCH_PHOTOSHOP = '1'
node agent/configure.js 'C:\Tools\lightroom-mcp\lightroom-mcp-windows-x64.exe'
```

Lightroom 示例采用 Automaat lightroom-mcp 的 stdio 形式，工具集为 all。需事先安装对应的 Lightroom Classic 插件、打开目标目录并启动插件服务。先用 get_selected_photos 检查连接。该外部服务具有独立的目录写权限，不受本项目工作目录约束。仅需选片和比较时可完全不接入。

## 服务输入

生成配置默认使用 `work/photos/`。手工运行 `node agent/server.js` 时如未指定 RETOUCH_ROOT，默认使用项目下的 work。请设置为专用的本机绝对路径。以下 JSON 均是单次工具参数，文件路径相对于该目录。使用已有输入文件和未使用过的输出名。

| 工具 | 参数示例 |
| --- | --- |
| get_grade | `{}` 列表，或 `{"look":"航展背光","issues":["白点","涂抹"]}` |
| raw_contact_sheet | `{"folder":"raw","output":"raw01"}` |
| develop_raw | `{"file":"raw/frame.ARW","output":"dev01"}` |
| make_contact_sheet | `{"folder":"previews","output":"sheet01"}` |
| read_selection | `{"file":"selection.json"}` |
| prepare_tiff | `{"file":"export/frame.tif","output":"edit01","ai":false}` |
| finish_photoshop | `{"job":"edit01","mix":58,"edges":29,"lift":false}` |
| compare_photos | `{"before":"previous/frame.jpg","after":"edit01/natural.jpg","output":"check01","x":300,"y":250}` |

- 浏览器下载的选单需要放在工作目录内。read_selection 只返回勾选“要修”的主名。主名并非 Lightroom 目录 ID。
- 输出名由 1–64 个英文字母、数字、下划线或短横线组成。请勿使用 Windows 保留名。工具串行运行。大图和 GPU 处理可能超过部分客户端的超时阈值，重试前检查 ready.json、已导出文件和 Photoshop 状态。
- 只有在 Windows 并设置 RETOUCH_PHOTOSHOP=1 时才提供分层工具。使用本机 PowerShell、Photoshop COM 和随项目分发的 JSX。禁止将脚本路径、代码或模型路径作为模型的调用参数。只在自己控制的工作区运行，避免符号链接和不可信任务目录。
- RETOUCH_MODEL 必须指向可信的本机可执行文件。ai 为 true 且未设置模型路径时会返回错误。配置文件仅保存路径和开关，不需要写入 API 密钥。
- 本服务不向外发送图片。使用云端模型的 Agent 能否访问文件、接收到哪些结果，取决于它的其他工具和客户端设置。

## 可选 Z Process 工具

按[接入指南](zprocess.md)启用 `zprocess_check` 与 `zprocess_tiff`。启用这两个工具后，本地服务有 9 个工具，Windows 同时开启 Photoshop 时有 10 个。

## 调色查询

`get_grade` 可单独使用，无需 Lightroom。用空参数获取场景、ID 与问题列表，或传中文全名或英文 ID。只给 issues 时采用自然通透。返回原则、逐步配方和纠偏建议，具体调用见[调色手册](grading.md)。更新旧服务后重新加载客户端即可发现工具。

## 示例任务

> 读取 selection.json，只处理“要修”的 RAW。先核对同名文件和目录，取一张在虚拟副本上试修，保留旧成片。优先原生 RAW 降噪，失败则导出 16 位 sRGB TIFF。用本地模型轻度降噪，在 Photoshop 做边缘锐化，交付前后对比页和分层文件。报告实际运行的步骤，未经确认不要批量覆盖或发布照片。

## 验证和故障排查

`npm test` 使用 MCP 客户端握手并实际调用七个基础工具。Photoshop 需要单独在本机验证。先跑 `npm run demo`，然后在默认配置的 work/photos 中放入合成的 target.tif，调用 prepare_tiff 和 finish_photoshop。已有导出时换一个任务名。若无法使用 COM，保留准备好的 source.tif、smooth.png 和 edges.png，检查 Photoshop 安装、脚本执行策略和当前桌面会话。
