---
name: shibaraw-wildlife
description: 用 ShibaRAW 复核飞鸟、栖鸟和野生动物。Check eye focus, feather strands and tail edges. Keep branches out of the background sample.
---

# 鸟类与野生动物

1. 只读查看用户选片。检查眼部焦点、羽枝、喙缘和毛发。取无枝叶的虚化背景测噪声。只咨询建议时不创建候选。
2. 在降噪实验室选「鸟类与野生动物」。有试修授权时先生成一张 `local` 候选。使用 MCP 时先核对 `studio_selection` 的 edit 状态和 revision，再传 expectedRevision 给 `studio_trial`。用 `studio_qa` 查看结果。
3. 先用轻度保护眼部及顺向羽枝。检查尾羽和树枝间的空隙，减去误选背景。在 100% 下对比相同位置。亮度差超过 3 级、边缘强度比超出 93–112% 或彩噪增量超过 0.9 时人工复核。指标缺失时换区检查。
4. 按需查询 `get_grade` 的 `wildlife` 配方。以环境光和可信的中性色为准，保留羽色随角度的自然变化。压住白羽高光，少量提亮暗羽，避免把黑羽调成灰色。控制背景绿色溢出，保留羽毛和虹膜本来的颜色。
5. 细羽粘连、眼周白边或虚化背景变粗时回退。运动模糊不能靠锐化补救。记录取舍，保留原片和交付选择。后续精修参考 [RAW 精修](../raw-retouch/SKILL.md)。
