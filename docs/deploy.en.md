# Local setup

[简体中文](deploy.md) · **English** · [Project home](../README.en.md)

Use Node.js 22.12 or later and npm. If PowerShell blocks `npm.ps1`, use `npm.cmd`. For an existing checkout, run `npm ci` after updating the project.

```sh
git clone https://github.com/Tonyfzd/raw-retouch-workflow.git
cd raw-retouch-workflow
npm run setup
```

On first use, setup runs `npm ci` if `node_modules` is missing. Allow network access for the clone and dependency install. Setup generates configuration snippets and a Chinese `PROMPT.md` under `work/clients/<id>/`, then checks the local MCP server. For English instructions, use the [prompt library](prompts.en.md).

You supply your own client, Adobe applications and optional model. Running setup again refreshes the generated snippets. Installed configurations stay in place.

## Connect a client

Choose one row. The `--install` option creates project files only if the destination is free. If a file already exists, merge the required entries from the generated snippet. Register each server once.

| Client | Command | Project file or manual step |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/mcp/) | `npm run setup -- codex --install` | Open the trusted project with `.codex/config.toml`. |
| [Antigravity](https://antigravity.google/docs/plugins/) | `npm run setup -- antigravity --install` | Find `plugin.json` and `mcp_config.json` under `.agents/plugins/raw-retouch/`. |
| [Claude Code](https://code.claude.com/docs/en/mcp) | `npm run setup -- claude --install` | `.mcp.json` |
| [Cursor](https://cursor.com/docs/context/mcp) | `npm run setup -- cursor --install` | `.cursor/mcp.json` |
| [VS Code / Copilot](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) | `npm run setup -- vscode --install` | `.vscode/mcp.json` uses `servers`. |
| [Gemini CLI](https://geminicli.com/docs/cli/tutorials/mcp-setup/) | `npm run setup -- gemini --install` | `.gemini/settings.json` |
| [OpenCode](https://opencode.ai/docs/mcp-servers) | `npm run setup -- opencode --install` | `opencode.json` uses `mcp` and a local command array. |
| [Claude Desktop](https://modelcontextprotocol.io/docs/develop/connect-local-servers) | `npm run setup -- desktop` | Merge `mcpServers` from `work/clients/desktop/claude_desktop_config.json` into your desktop configuration. |
| Other stdio clients | `npm run setup -- generic` | Map `command`, `args` and `env` from `work/clients/generic/mcp_config.json` to the client's format. |

Desktop and generic setup leave global settings untouched. This server needs a local client that can launch a stdio process and read local files. For an HTTP-only assistant, ask for CLI commands and run them locally.

## Optional integrations

The default photo root is `work/photos/`. Give the service a dedicated local folder. Generated configurations use absolute paths, so regenerate them and review the differences if you move Node.js, the checkout or the photo folder.

This PowerShell example enables Photoshop, sets a local model and connects an existing Lightroom bridge. Keep only the options you need. Omit `--lightroom` if your client already has that service.

```powershell
$env:RETOUCH_PHOTOSHOP = '1'
$env:RETOUCH_ZPROCESS = '1'
$env:RETOUCH_MODEL = 'C:\Tools\waifu2x\waifu2x-ncnn-vulkan.exe'
npm run setup -- codex --root 'E:\PhotoJobs' --lightroom 'C:\Tools\lightroom-mcp\lightroom-mcp-windows-x64.exe'
```

Review the snippets before adding `--install` or merging by hand. The [Lightroom bridge](agents.en.md) has separate catalog permissions. Photoshop automation requires Windows COM. You can still cull, develop, prepare layers and compare photos on other systems.

## Verify or remove the connection

1. Open the project, review the client's trust prompt and reload MCP. Call `get_grade` with `{"look":"natural"}`. If your client supports MCP prompts, try `retouch_start`.
2. Run `npm run doctor` to check stdio communication, tool discovery, a recipe lookup and the starting prompt using the current shell environment. Check your IDE, Lightroom connection and Photoshop installation separately.
3. Run `npm test` for decoding, Studio and MCP tests. Expect seven tools by default, eight with Photoshop enabled on Windows, nine with Z Process enabled, and ten with both enabled. [Studio integration](studio.en.md#subject-review-and-mcp) adds four more tools. Local tests cover configuration formats and the server. Verify the connection in your chosen client.
4. To disconnect, remove only the entries you added or the dedicated plugin directory, then reload MCP. Keep machine-specific configuration out of Git.
