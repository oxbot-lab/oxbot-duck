<div align="center">

# 从 Microduck 运行时到 FLOW AIO45
**Runtime Architecture Comparison: Onboard Linux vs. Bare-Metal Flight Controller**

<p>
  <a href="../firmware/README.md"><strong>Oxbot 板载固件指南</strong></a> ·
  <a href="../firmware/docs/protocol.md">二进制通信协议</a> ·
  <a href="rl-upstream.md">训练工程差异</a> ·
  <a href="../README.md">← 返回中文首页</a> ·
  <a href="../README.en.md" lang="en">English Home</a>
</p>

</div>

---

两套工程承担同一项整机实时职责：接收移动或动作指令，结合惯导与关节反馈以 **50 Hz** 解算下一步关节目标并驱动机器鸭。Pollen Robotics 原版 [Microduck](https://github.com/pollen-robotics/microduck/tree/8b1da22096c6b64b2aacded79f084deef0ece5e8)（及后续至 [`7e967da`](https://github.com/pollen-robotics/microduck/tree/7e967daa1c97d22026345d06a5f80f5d47131637) 的 `daemon-v0.23.2`+ 演进）在机载 RK3566 上运行多个 Linux 守护服务；Oxbot Duck 则用一份裸机 C11 固件把运动控制浓缩到 **FLOW AIO45** 飞控（`AT32F435`），将策略训练与可视化配置留给电脑和浏览器。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.zh.svg">
    <img src="assets/architecture-light.zh.svg" width="100%" alt="FLOW AIO45 50 Hz 片上推理与 15 槽卡带架构">
  </picture>
</p>

---

## 1. 核心职责逐项对照

| 系统职责 | Pollen Robotics Microduck（上游基线） | Duck V1（本仓实现） |
| --- | --- | --- |
| **50 Hz 运动控制** | Linux `robotd` 加载策略，按 50 Hz 更新 XL330 关节目标 | `AT32F435` 裸机运行步态状态机、姿态滤波与 `int8-g32`/`fp16` 推理，经 `1 Mbaud` 半双工总线直驱 15 只飞特 `HD-1910` 舵机（[控制源码](../firmware/src/control/)） |
| **策略打包与存储** | Linux 直接读取训练工程导出的 `.onnx` 文件 | 浏览器或 CLI 将 `.onnx` 量化为带动作运行参数与自检向量的 `DOMF v5` 镜像。片外 8 MB Flash 设 **15 个 512 KB 槽位**：槽 `0` 存步态（常驻 `448 KB` SRAM），槽 `1–14` 存动作（约 `75 ms` 热切）（[转换器](../firmware/tools/export_model.py) · [模型存储](../firmware/src/storage/model_store.c)） |
| **遥控与上位机链路** | 游戏手柄及机载服务，配合 `robotctl`、`duckctl` 管理 | 板载 ELRS 接收机输入 CRSF 遥控帧；USB-C、蓝牙与背面 GPS 座 `UART7` 运行同一套带 CRC16 的二进制协议（[协议规范](../firmware/docs/protocol.md)） |
| **标定与固件更新** | 配置、OTA 更新与回退由机载 Linux 服务管理 | 关节零点、IMU 矩阵、动作开关与配音以磨损均衡记录存于片外 Flash 末尾扇区；动作按槽独立替换；主控程序经芯片 ROM DFU（USB 或蓝牙桥接）刷写（[存储层](../firmware/src/storage/) · [刷写脚本](../firmware/tools/flash.py)） |
| **多媒体与高阶扩展** | 机载运行相机视频流、ToF、NFC 与音频服务 | Duck V1 标准套件经 `UART7` 驱动 `YX9100-16P` 播放 95 段音库；用户另购并自行安装 RK3566 扩展后，可在同套 `01–39` 打印头壳内原位装入 `Radxa ZERO 3W (RK3566)` + 双麦 HAT + `IMX219` 相机 + `VL53L5CX` 测距 + `2507` 风扇，经 `UART7 (1.5 Mbaud)` 分层协同控制并接管动作配音（[RK3566 协同栈](../radxa/README.md) · [物料与接线](../bom/README.md#radxa-bom)） |

> **上游演进说明（`8b1da22` → `7e967da`）**：上游 `pollen-robotics/microduck` 近期版本围绕机载 Linux 栈新增了量产 DVT 运动学（含嘴部铰链与平行 ToF 支架）、`duckctl report` 故障诊断上报、BLE 扩展广播及遥测开关文档。Oxbot Duck 无机载 Linux 服务或云端遥测，主控固件保持纯粹的本地 `61 → 14` 裸机推理与第 15 轴独立控嘴架构。

---

## 2. 固件与动作卡带解耦机制

主控内部 Flash（固件代码）与片外 `W25Q64` Flash（15 个模型槽 + 3 个配置扇区）物理隔离：
- **独立演进**：升级主控固件不会覆盖任何已安装的步态、动作、关节零点、IMU 矩阵或配音混搭；发布包附带 `SHA256SUMS` 与许可证声明供校验。
- **随附模型资产**：[`firmware/policies/`](../firmware/policies/) 提供 **7 份默认 ONNX 源码策略**（走路 `walk` + 啄地 `pick`、前滚翻 `roll`、摔倒自起 `getup`、坐站 `sit`、兴奋 `excited`、害羞 `shy`）；网页配置器 [`dashboard/public/models/`](../dashboard/public/models/) 另附咯咯笑、扭屁股、神气、哼和 18.3 秒跳舞共 **12 款即装板用镜像**。
- **自定义策略上板**：只要训练导出的 ONNX 满足 `Sub → Div → 4×Gemm(transB) + 3×Elu(alpha=1)`（`61` 输入 → `14` 输出，单层宽度 `≤ 512`），无需改动固件即可在浏览器或命令行打包进任意动作槽。详见 [通信协议 MODELS 章节](../firmware/docs/protocol.md#614-models15)。

---

<details>
<summary><strong>English Summary</strong></summary>

<br>

Oxbot Duck replaces the onboard Linux runtime (`robotd` on RK3566) of Pollen Robotics’ Microduck with bare-metal C11 firmware running on a **FLOW AIO45** (`AT32F435`). The MCU executes the 50 Hz control loop, estimates attitude from the onboard `ICM-42688-P`, runs quantized (`int8-g32` or `fp16`) `61 → 14` MLP inference in a `448 KB` SRAM arena, and drives 15 `FEETECH HD-1910` bus servos.

Firmware (internal flash) and motion policies (15 × 512 KB slots in 8 MB external W25Q64 flash) update independently over ROM DFU and the unified `OX` binary protocol (identical across USB-C, BLE, and `UART7`). Seven default ONNX policies ship in [`firmware/policies/`](../firmware/policies/) and twelve pre-built board images ship in [`dashboard/public/models/`](../dashboard/public/models/). Vision, multi-zone ToF ranging, dual-mic audio, and high-level AI run as a separately purchased, user-installed DIY expansion inside the Duck V1 printed head on a **Radxa ZERO 3W (`RK3566`)** wired to `UART7` at `1.5 Mbaud` (see [`radxa/README.md`](../radxa/README.md) and [`firmware/README.md`](../firmware/README.md)).

</details>

---

<p align="center">
  <sub>Oxbot Duck 原创固件代码采用 CC BY-NC-SA 4.0；随附的自训权重与板用模型采用相同许可 · <a href="../README.md#致谢与许可证">查看项目分项许可</a></sub>
</p>
