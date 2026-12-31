<h1 align="center">
  <img src="docs/assets/shibaraw.svg" width="100%" alt="ShibaRAW — AI Photography Workflow. Your photos. Your style. Your local AI.">
</h1>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
   ·  <a href="docs/studio.md">工作台指南</a>
   ·  <a href="docs/agents.md">AI 助手</a>
   ·  <a href="docs/cli.md">命令行</a>
</p>

<p align="center">
  <strong>在本机完成 RAW 和 JPEG 选片、降噪、调色与交付。</strong><br>
  圈出要修的对象，分别写下要求。每项调整都可以单独预览、接受或撤回。
</p>

<p align="center">
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/ShibaRAW-Setup-2.9.1-x64.exe"><img src="docs/assets/setup.svg" width="164" alt="下载 Windows x64 安装版"></a>
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/ShibaRAW-Portable-2.9.1-x64.exe"><img src="docs/assets/portable.svg" width="164" alt="下载 Windows x64 便携版"></a>
</p>

<p align="center">
  <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.1">v2.9.1</a> · Windows x64 正式版 · 未使用 Windows Authenticode 签名 · <a href="https://github.com/Tonyfzd/raw-retouch-workflow/releases/download/v2.9.1/SHA256SUMS.txt">校验 SHA-256</a>
</p>

## 一张照片，三个局部要求

![ShibaRAW 调色工作室。合成湖景中的船身、两岸林线和太阳分别标为三个对象。](docs/assets/studio-zh.png)

在 **调色工作室 → 多对象局部** 里，给同一张照片的不同区域分别下指令。上图使用合成插画演示实际界面。

| 对象 | 可以这样写 | 在工作台里怎么做 |
| --- | --- | --- |
| **① 船身** | 提亮暗部，保留船桨边缘。 | 为同一对象添加「调整」和「保留细节」两条要求。 |
| **② 林线** | 左右两岸都稍微降低反差。 | 将两块分开的选区并入一个对象，一起调色。 |
| **③ 太阳** | 保持太阳的轮廓和亮度。 | 单独圈出高光，选择「锁定不改」。 |

[多对象修图指南](docs/region-editing.md) · [下载离线标注示例](https://github.com/Tonyfzd/raw-retouch-workflow/raw/refs/heads/main/docs/prototypes/region-notes.html)（在浏览器中打开，仅演示标注和 JSON 导出）

## 第一次使用

**Windows 用户**可选上方的安装版（Setup）或免安装便携版（Portable）。运行前请按 [发布页](https://github.com/Tonyfzd/raw-retouch-workflow/releases/tag/v2.9.1) 的说明验证 GitHub 构建证明和 SHA-256。Windows 可能显示未知发布者提示。打开工作台后点「试用合成示例」，无需自己的照片、Adobe 软件或独立显卡。

**从源码启动**需要 Node.js 22.12+、npm 和 Git。若 PowerShell 限制运行 `npm.ps1`，可改用 `npm.cmd`。

```sh
git clone https://github.com/Tonyfzd/raw-retouch-workflow.git
cd raw-retouch-workflow
npm ci
npm run studio -- --open
```

工作台默认只监听本机 `127.0.0.1:4317`。原片保留，修图结果另存为独立版本。使用外部 AI 助手前，请核对会发送的图像、文字和客户端权限。

## 按拍摄流程查找功能

| 想做什么 | 从这里开始 |
| --- | --- |
| 从一组连拍里选出清晰的照片 | [智能选片](docs/studio.md#智能选片) · [RAW 兼容性](docs/raw.md) · [直接处理 FINE JPEG](docs/studio.md#直接修-fine-jpg) |
| 降低暗部颗粒，检查羽毛和细线 | [降噪实验室](docs/studio.md#降噪实验室) · [100% 局部复核](docs/cli.md#局部复核) |
| 参考一张作品调色，记住自己的偏好 | [调色工作室](docs/studio.md#调色工作室) · [14 种配方与常见问题](docs/grading.md) |
| 把局部要求复用到连拍组 | [先试跑三张，再复核匹配结果](docs/region-editing.md#burst-transfer) |
| 交给 Lightroom Classic 或 Photoshop | [16 位 TIFF 与分层流程](docs/cli.md#处理自己的照片) · [Photoshop 回流](docs/studio.md#局部保护与-photoshop-回流) |
| 输出多种尺寸和可选摄影边框 | [批次交付与隐私检查](docs/studio.md#专业批次交付) |

## 连接本地工具

- **AI 助手**　[复制部署提示词](docs/cli.md#快速部署到本地-agent)，在 Codex、Antigravity、Claude Code、Cursor、VS Code、Gemini CLI 或 OpenCode 中使用。[MCP 工具与提示词](docs/agents.md)
- **可选降噪引擎**　可从内置滤镜开始，按需安装 DRUNet、SCUNet，或按[接入指南](docs/agents.md#z-process-接入)连接 [Z Process Community](https://github.com/ryugen1221/z-process-community#use)。

---

[桌面版与更新](desktop/README.md) · [测试用例](docs/test-cases.md) · [开发路线图](docs/roadmap.md) · [反馈问题](https://github.com/Tonyfzd/raw-retouch-workflow/issues) · [MIT 许可](LICENSE)
