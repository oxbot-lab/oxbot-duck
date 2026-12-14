# 硬件代际与兼容范围 · Hardware generations

整机代际由主控平台及其配套结构、硬件决定。给现有机器鸭加装外设，沿用原来的整机代际。

| 机型与状态<br>Hardware and status | 主控与交付范围<br>Controller and scope |
| --- | --- |
| **Duck V1** · 当前标准套件<br>Current standard kit | 当前机身结构与 AIO45／AI45 方案归入 Duck V1。本仓库固件的具体板型是 **FLOW AIO45（AT32F435）**，可独立运行步态与动作。<br>The current airframe and AIO45/AI45 platform belong to Duck V1. The documented firmware target is the FLOW AIO45. |
| **Duck V1 + RK3566** · 用户可选 DIY 扩展<br>Optional DIY expansion | 标准套件不含 RK3566 开发板和扩展所需的相机、ToF、双麦声卡、风扇等配件。用户按扩展清单自行购买、组装、接线和配置。AIO45 继续负责运动控制。<br>Buy the companion board and extra parts separately and install them yourself. The AIO45 continues to control motion. |
| **Duck V2** · 规划中<br>Planned generation | 将采用其他主控板，机械结构和配套硬件也会调整。具体板型、BOM、打印件和固件目标尚未发布。<br>Duck V2 will use a different controller with revised mechanical and electrical hardware. Its parts list, prints and firmware target are pending. |

**从哪里开始。** 复刻现款请使用 [Duck V1 标准 BOM](../bom/README.md#purchased)、[打印文件](../bom/STL/)和 [AIO45 固件](../firmware/README.md)。需要头部感知时，再看 [DIY 增配清单](../bom/README.md#radxa-bom)与 [RK3566 安装说明](../radxa/README.md)。未来 V2 资料将单独标明适用机型与兼容范围，现有 V1 链接继续用于 V1。

**How to choose.** Start with the standard Duck V1 BOM, prints and firmware. Use the separate expansion list only if you want to build the RK3566 add-on. Use hardware documentation explicitly marked for your generation.

**工程标识。** RL 里的 `oxbot_v2` 是当前 Duck V1 使用的仿真模型标识，`oxbot_v1` 是保留给早期踢球配方的模型标识。训练环境变量、任务 ID、固件版本、协议版本及配件型号（例如 ReSpeaker HAT V2.0）都有各自的版本体系。

**Engineering identifiers.** The `oxbot_v2` simulation profile represents the current Duck V1 build; `oxbot_v1` identifies a legacy training profile. These names, firmware versions, protocol versions and accessory revisions are independent of the product generation.
