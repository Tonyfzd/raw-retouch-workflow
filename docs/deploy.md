# 本地快速部署

**简体中文** · [English](deploy.en.md)

需要 Node.js 22.12+ 和 npm。命令在克隆后的项目根目录执行。Windows PowerShell 如拦截 npm.ps1，用 npm.cmd。现有旧版项目请先执行 `npm ci` 更新依赖。

```sh
git clone https://github.com/Tonyfzd/raw-retouch-workflow.git
cd raw-retouch-workflow
npm run setup
```

首次没有 node_modules 时由 setup 调用 npm ci。需要网络和仓库读取权限。脚本生成所有客户端的配置与 PROMPT.md，运行 stdio 握手、工具清单、配方查询和提示词自检。输出在 `work/clients/<id>/`。每次重新生成会更新该目录内的片段，安装到客户端的文件独立保留。脚本不安装 IDE、模型或 Adobe 软件。

## 直接安装到当前项目

下列命令任选其一。安装位置相对于仓库根目录。只写尚不存在的文件，已有配置会停止写入，请从对应片段中合并所需的服务。不要注册两次同名服务。

| 客户端和配置参考 | 命令 | 项目文件或接入方式 |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/mcp/) | `npm run setup -- codex --install` | .codex/config.toml，在受信任项目中加载 |
| [Antigravity](https://antigravity.google/docs/plugins/) | `npm run setup -- antigravity --install` | .agents/plugins/raw-retouch/ 中的 plugin.json 和 mcp_config.json |
| [Claude Code](https://code.claude.com/docs/en/mcp) | `npm run setup -- claude --install` | .mcp.json |
| [Cursor](https://cursor.com/docs/context/mcp) | `npm run setup -- cursor --install` | .cursor/mcp.json |
| [VS Code / Copilot](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) | `npm run setup -- vscode --install` | .vscode/mcp.json，使用 servers |
| [Gemini CLI](https://geminicli.com/docs/cli/tutorials/mcp-setup/) | `npm run setup -- gemini --install` | .gemini/settings.json |
| [OpenCode](https://opencode.ai/docs/mcp-servers) | `npm run setup -- opencode --install` | opencode.json，使用 mcp 和本地命令数组 |
| [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) | `npm run setup -- desktop` | 合并 work/clients/desktop/claude_desktop_config.json 的 mcpServers 到客户端配置 |
| 其他 stdio 客户端 | `npm run setup -- generic` | 使用 work/clients/generic/mcp_config.json，按客户端格式映射 command、args 和 env |

桌面版和通用片段不直接写用户全局设置。工作目录仅支持本机文件。远程网页聊天或仅支持 HTTP 的客户端不能直接使用此 stdio 服务。没有工具调用能力时，可以用[通用提示词](prompts.md)生成本地命令并人工执行。

## 可选能力

默认照片根目录为 work/photos。配置中写入当前 Node 和项目绝对路径，工作目录或 Node 位置改变时重新生成并检查差异。仅把可信的照片子目录交给本地服务。下面以 Windows PowerShell 为例，同时指定工作目录、Lightroom 桥、照片模型和 Photoshop。删除不需要的选项。

```powershell
$env:RETOUCH_PHOTOSHOP = '1'
$env:RETOUCH_ZPROCESS = '1'
$env:RETOUCH_MODEL = 'C:\Tools\waifu2x\waifu2x-ncnn-vulkan.exe'
npm run setup -- codex --root 'E:\PhotoJobs' --lightroom 'C:\Tools\lightroom-mcp\lightroom-mcp-windows-x64.exe'
```

以上只生成片段。确认路径后再加 --install，或者手工合并。已经有 Lightroom 服务时省略 --lightroom。外部桥接工具有单独的目录写权限，连接方法见[Agent 操作手册](agents.md)。Photoshop 分层依赖 Windows COM，需单独开启。其他系统可以使用选片、显影、图层准备和画质复核。

## 验收与撤回

1. 在客户端打开项目并重新加载 MCP，按客户端要求确认信任。调用 get_grade，参数为 `{"look":"自然通透"}`。根据客户端支持情况使用 retouch_start，或复制生成的 PROMPT.md。
2. 终端执行 `npm run doctor` 可复查本地服务。它使用当前进程的环境变量，检查本项目 stdio 通信；不检查 IDE 是否加载、Lightroom 是否在线或 Photoshop 是否安装。
3. 使用 `npm test` 检查解码、工作台和 MCP 调用。默认 7 个工具；Windows 启用 Photoshop 后为 8 个；启用 Z Process 后为 9 个，同时开启 Photoshop 为 10 个。开启 [Studio 协作](studio.md#题材复核与-agent-协作) 另加 4 个。各客户端的配置格式与本地服务分别验证，未逐个登录所有客户端。
4. 如需撤回，移除本次增加的 raw_retouch 条目或独立插件目录，保留原有其他设置。项目生成的本地配置不纳入 Git。
