---
name: shibaraw-macro
description: 用 ShibaRAW 复核昆虫、花卉、菌类与微距生态。Check in-focus antennae, wing veins and pollen. Keep out-of-focus highlights soft.
---

# 微距生态

1. 只读查看用户选片。检查焦平面上的复眼、触须、翅脉或花粉。取焦外平坦区测噪声。只咨询建议时不创建候选。
2. 在降噪实验室选「微距生态」。有试修授权时先生成一张 `local` 候选。使用 MCP 时先核对 `studio_selection` 的 edit 状态和 revision，再传 expectedRevision 给 `studio_trial`。用 `studio_qa` 查看结果。
3. 先试轻度，仅在合焦区域补选。留意透明翅膀和触须，排除焦外光斑。在 100% 下对比相同位置。亮度差超过 2 级、边缘强度比超出 94–109% 或彩噪增量超过 0.8 时人工复核。指标缺失时换区检查。
4. 按需查询 `get_grade` 的 `macro` 配方。中性参照应避开花瓣反光和叶片透射光。保护露珠与甲壳高光，保留柔和阴影和焦外亮斑。先查红黄花瓣单通道溢出，必要时只降低对应色彩饱和度。
5. 复眼变成规则假纹、细须断裂或焦外光斑出现硬边时回退。记录取舍，保留原片和交付选择。后续精修参考 [RAW 精修](../raw-retouch/SKILL.md)。
