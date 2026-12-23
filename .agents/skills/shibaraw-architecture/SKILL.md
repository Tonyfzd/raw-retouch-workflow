---
name: shibaraw-architecture
description: 用 ShibaRAW 复核城市建筑、室内空间和幕墙。Check window grids, masonry and roof edges for halos or moiré. Sample a plain wall.
---

# 建筑空间

1. 只读查看用户选片。检查垂直线、窗框、砖缝与屋檐逆光边缘。取均匀墙面测噪声。只咨询建议时不创建候选。
2. 在降噪实验室选「建筑空间」。有试修授权时先生成一张 `local` 候选。使用 MCP 时先核对 `studio_selection` 的 edit 状态和 revision，再传 expectedRevision 给 `studio_trial`。用 `studio_qa` 查看结果。
3. 用全图均衡对比窗格和屋檐，格栅出现彩纹时先检查原始解码。透视校正另行确认裁切。在 100% 下对比相同位置。亮度差超过 3 级、边缘强度比超出 92–108% 或彩噪增量超过 1 时人工复核。指标缺失时换区检查。
4. 按需查询 `get_grade` 的 `architecture` 配方。按中性建材校色，混合灯光的冷暖过渡分区保留。先保住窗外高光，再提室内阴影，避免把立面亮暗压平。检查玻璃的青色和墙面的反射色，局部校正抢眼偏色。
5. 直线出现重边、墙面失去纹理或窗框泛白时降低锐化并回看基准。记录取舍，保留原片和交付选择。后续精修参考 [RAW 精修](../raw-retouch/SKILL.md)。
