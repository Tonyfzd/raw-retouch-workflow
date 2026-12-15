# 项目协作

处理照片先读 [.agents/skills/raw-retouch/SKILL.md](.agents/skills/raw-retouch/SKILL.md)。工作输入与产物只放在本机工作目录。使用独立输出，不覆盖原片，不把照片、目录库、模型、日志或本机配置提交到 Git。

开发时用 Node.js 22.12+，在项目根目录运行 `npm ci` 和 `npm test`。改动分层脚本时用 `npm run demo` 的合成图先验证。只在已安装且用户授权使用的 Windows Photoshop 环境中做应用联调。
