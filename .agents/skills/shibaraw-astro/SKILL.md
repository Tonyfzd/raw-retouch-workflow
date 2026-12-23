---
name: shibaraw-astro
description: 用 ShibaRAW 复核星野、银河和带地景的夜空。Check dim stars, dust lanes and blank sky. Compare frames before treating a point as a hot pixel.
---

# 星空银河

1. 只读查看用户选片。检查最暗可辨的星点、银河尘带和地平线。在无星空隙测噪声。只咨询建议时不创建候选。
2. 在降噪实验室选「星空银河」。有试修授权时先生成一张 `local` 候选。使用 MCP 时先核对 `studio_selection` 的 edit 状态和 revision，再传 expectedRevision 给 `studio_trial`。用 `studio_qa` 查看结果。
3. 对照邻帧辨认固定热像素，无法确认的单像素亮点先保留。优先试全图轻度，单独检查前景树枝。在 100% 下对比相同位置。亮度差超过 2 级、边缘强度比超出 92–110% 或彩噪增量超过 0.7 时人工复核。指标缺失时换区检查。
4. 按需查询 `get_grade` 的 `astro` 配方。从拍摄白平衡出发，保留星色差异，避免把光污染校成整片蓝色。压住地面灯光，黑位留出暗云层次，避免为提亮银河整体推高阴影。轻调自然饱和度，分开处理地平线偏色和深空底色。
5. 暗星消失、星点膨胀或背景出现断层时退回基准。记录取舍，保留原片和交付选择。后续精修参考 [RAW 精修](../raw-retouch/SKILL.md)。
