# 项目协作

处理照片先读 [.agents/skills/raw-retouch/SKILL.md](.agents/skills/raw-retouch/SKILL.md)。工作输入与产物只放在本机工作目录。使用独立输出，不覆盖原片，不把照片、目录库、模型、日志或本机配置提交到 Git。

开发时用 Node.js 22.12+，在项目根目录运行 `npm ci` 和 `npm test`。改动分层脚本时用 `npm run demo` 的合成图先验证。只在已安装且用户授权使用的 Windows Photoshop 环境中做应用联调。

## Windows 发布规则（所有协作代理，包括 AGY）

从 v2.9.0 起，Windows Authenticode 可选。仅在未配置签名凭据且主程序、安装版和便携版均为 NotSigned 时允许未签名发布，并在中英文首页和发布页明确披露。配置签名后必须全部验证有效，任何无效或混合状态均阻止发布。

按 [桌面发布验收](desktop/README.md) 操作。GitHub Actions 构建来源证明、逐文件验签、SHA-256 与更新清单、回归和包内自检、安装与卸载、便携版、连续五轮合成图多模型正常退出均为必检项。核对发布草稿与验收文件摘要一致。正式版使用稳定版本号和 stable 通道，通过后才可设为 Latest。该规则不授予推送、发布、购买证书或更改系统安全策略的权限。
