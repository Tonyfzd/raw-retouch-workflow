# MCP tools for local photo editing

[简体中文](agents.md) · **English** · [Project home](../README.en.md)

Start with [client setup](deploy.en.md) and the [English prompts](prompts.en.md). The project runs a local stdio server named `raw_retouch`. If your assistant misses the [project skill](../.agents/skills/raw-retouch/SKILL.md), ask it to read the file explicitly.

## Configure by hand

After `npm ci`, run `node agent/configure.js` from the repository root to generate two configuration files. Each run replaces these snippets and leaves your client settings intact.

| Generated file | How to use it |
| --- | --- |
| `work/config/config.toml` | Merge the required `mcp_servers` sections into the trusted project's `.codex/config.toml`. |
| `work/config/mcp_config.json` | Merge the required entries into `mcpServers` for Antigravity or a compatible client. |

See the [TOML](../agent/config.example.toml) and [JSON](../agent/mcp_config.example.json) examples. To include existing optional tools, adjust these PowerShell paths before running the generator.

```powershell
$env:RETOUCH_MODEL = 'C:\Tools\waifu2x\waifu2x-ncnn-vulkan.exe'
$env:RETOUCH_PHOTOSHOP = '1'
node agent/configure.js 'C:\Tools\lightroom-mcp\lightroom-mcp-windows-x64.exe'
```

The optional Automaat Lightroom MCP server uses stdio and the `all` toolset. Install its matching Lightroom Classic plugin, open the correct catalog, start the plugin service and check `get_selected_photos` before making changes. Register the bridge only once. Its catalog writes are independent of the photo root. You can cull and compare files without it.

## Tool arguments

Generated configurations set `RETOUCH_ROOT` to `work/photos/` by default. Launching `node agent/server.js` directly without that variable defaults to `work/`. Choose a trusted absolute folder for the root. Give tools relative paths inside it. Each row below is a separate example.

| Tool | JSON arguments |
| --- | --- |
| `get_grade` | `{}` for a list or `{"look":"airshow","issues":["白点","涂抹"]}` for a recipe |
| `raw_contact_sheet` | `{"folder":"raw","output":"raw01"}` |
| `develop_raw` | `{"file":"raw/frame.ARW","output":"dev01"}` |
| `make_contact_sheet` | `{"folder":"previews","output":"sheet01"}` |
| `read_selection` | `{"file":"selection.json"}` |
| `prepare_tiff` | `{"file":"dev01/frame.tif","output":"edit01","ai":false}` |
| `finish_photoshop` | `{"job":"edit01","mix":58,"edges":29,"lift":false}` |
| `compare_photos` | `{"before":"previous/frame.jpg","after":"edit01/natural.jpg","output":"check01","x":300,"y":250}` |

- Copy the browser's downloaded selection into the photo root. `read_selection` returns filename stems marked **要修** (Edit). Match each stem to a unique file before using Lightroom catalog IDs.
- Give each output a fresh name of 1–64 ASCII letters, digits, underscores or hyphens. Avoid reserved Windows names, symbolic links and untrusted job directories.
- Jobs run sequentially. If a client times out on a large image, check `ready.json`, exported files and Photoshop before retrying.
- For `ai: true`, configure `RETOUCH_MODEL` with a trusted local executable. The tool fails if the path is missing. Keep executable paths in configuration and pass only the documented arguments to tools.
- Windows exposes `finish_photoshop` with `RETOUCH_PHOTOSHOP=1`. It uses PowerShell, Photoshop COM and the included JSX. No separate Photoshop MCP server is required.
- The server needs no API key and processes images locally. Review the client's cloud settings and other file tools to control what your assistant can access or transmit.

## Optional Z Process tools

Follow the [integration guide](zprocess.en.md) to enable `zprocess_check` and `zprocess_tiff`. The server then offers nine tools, or ten with Photoshop enabled on Windows.

## Look up a recipe

Use `get_grade` independently of Lightroom. Pass an English look ID or a full Chinese look name. Supplying only issues selects the natural recipe. See the [English guide](grading.en.md) for the exact issue strings and translated advice.

## Test the handoff

Run `npm test` for the seven base tools. For Photoshop, run `npm run demo`, copy its synthetic `target.tif` into the configured photo root, then call `prepare_tiff` with that file and a new job name. Pass the same job name to `finish_photoshop`. If COM fails, keep `source.tif`, `smooth.png` and `edges.png` and check the Photoshop installation, script execution policy and active desktop session.
