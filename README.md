<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="README/assets/oxbot-duck-logo-dark.png">
  <img src="README/assets/oxbot-duck-logo-light.png" height="44" alt="Oxbot Duck">
</picture>

<p><strong>小型双足强化学习智能机器人 · 把整机大脑浓缩进一块飞控板</strong></p>

<p><strong>当前机型：Duck V1 · FLOW AIO45</strong><br>
<a href="https://item.taobao.com/item.htm?id=1099893651405&amp;skuId=6324620263487" title="在淘宝购买 Duck V1 标准套件">标准套件</a>可独立完成装配、标定和行走。</p>

<p><strong>可选 DIY 扩展 · 头部感知</strong><br>
标准套件不含 RK3566 开发板、相机、ToF 测距模块和双麦声卡等扩展件。<br>
需要头部感知时，请按<a href="bom/README.md#radxa-bom">扩展清单</a>另购并自行安装。加装后仍是 Duck V1。</p>

<p>
  <a href="https://duck.oxbot.cn/"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-config-dark.zh.svg"><img src="README/assets/btn-config-light.zh.svg" height="36" alt="打开配置器"></picture></a>&nbsp;
  <a href="dashboard/assembly-tutorial/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-tutorial-dark.zh.svg"><img src="README/assets/btn-tutorial-light.zh.svg" height="36" alt="三维装配教程"></picture></a>&nbsp;
  <a href="bom/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-bom-dark.zh.svg"><img src="README/assets/btn-bom-light.zh.svg" height="36" alt="物料与打印件"></picture></a>&nbsp;
  <a href="https://duck.oxbot.cn/#/tool/sound"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-sound-dark.zh.svg"><img src="README/assets/btn-sound-light.zh.svg" height="36" alt="试听 95 段叫声"></picture></a>&nbsp;
  <a href="https://oxbot.cn/oxbot-duck.html"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-product-dark.zh.svg"><img src="README/assets/btn-product-light.zh.svg" height="36" alt="官方产品页"></picture></a>
</p>

<p>
  <sub><strong>简体中文</strong> · <a href="README.en.md" lang="en">English</a></sub>
</p>

</div>

---

## 整机控制，一块就够

**Oxbot Duck** 以 Pollen Robotics 原版 [Microduck](https://github.com/pollen-robotics/microduck) 为灵感重新设计。不同于需要机载 Linux 单板电脑与独立转接板的传统方案，Oxbot Duck 用一块 **FLOW AIO45** 一体化主板（`AT32F435`）同时包揽了 **50 Hz 神经网络推理、浏览器直连舵机调试与三路舵机供电**。在桌面 Chrome 中打开 **[网页配置器](https://duck.oxbot.cn/)**，无需安装客户端即可经 USB 或蓝牙完成从设舵机 ID、三维引导标定到在线量化刷入自定义 ONNX 的全套操作。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/bento-core-dark.zh.webp">
    <img src="README/assets/bento-core-light.zh.webp" width="100%" alt="FLOW AIO45 三板合一：主控板 50 Hz、舵机调试板 USB/BLE、供电板 3 路总线">
  </picture>
</p>

---

## 灵活行动，玩出花样：实机演示与 15 个动作卡带槽

<p align="center">
  <a href="README/real-motions.webp"><img src="README/real-motions.webp" width="100%" alt="实机动作实拍：全向行走、摔倒自起、原地转向、兴奋互动、低头前滚翻、蹲身啄物"></a>
</p>

主控板上的 8 MB 片外 Flash 划分为 **15 个彼此独立的动作卡带槽**。`0` 号槽常驻全向步态，`1–14` 号槽存放技能、表情与舞步——升级主控固件不会抹掉任何动作与标定，从浏览器替换单个动作也不会影响已经调稳的步态。仓库随附 **[7 份默认 ONNX 源码策略](firmware/policies/)**，网页配置器共内置 **[12 款即装动作](dashboard/public/models/)**，可与头部音频板里的 **[95 段出厂叫声](https://duck.oxbot.cn/#/tool/sound)** 按动作时刻自由混搭。

---

## 从散件到首走：整机物料与四步装机

结构专为个人桌面 3D 打印机与工作台打磨：整机 **39 件打印结构件**（仅两只橙色柔性鞋底用 `TPU-85A`，其余 37 件及 2 件标定工装全为 `PLA`），**所有打印件连接点统一只用同一种 `PT2×6` 自攻螺丝**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/bento-kit-dark.zh.webp">
    <img src="README/assets/bento-kit-light.zh.webp" width="100%" alt="Oxbot Duck 整机散件平铺全景与六大部件组成">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/roadmap-dark.zh.svg">
    <img src="README/assets/roadmap-light.zh.svg" width="100%" alt="备料与打印 → 组装与编号 → 刷机与标定 → 落地试走">
  </picture>
</p>

1. **备料与打印** —— 对照单台清单清点 `FLOW AIO45`、15 只 `HD-1910` 舵机、14 颗大小轴承、一分三电源主线束及音频件；按原始朝向打印 `01–39` 号机身件和 `40–41` 号标定工装（拆舵机从动盘拧下的银色中心螺丝请留好复用）。
   → [单台采购清单](bom/README.md#purchased) · [分组打印表](bom/README.md#printed) · [STL 模型目录](bom/STL/)
2. **组装与编号** —— 跟随六章 48 步三维语音交互动画从脚踝装到头颈。合上头壳前先用电脑往音频板写入出厂音库；**串接总线前务必每次只单接一只舵机设好 ID**（右腿 `10–14`、左腿 `20–24`、头颈 `30–34`）。
   → [启动三维交互装配教程](dashboard/assembly-tutorial/README.md) · [15 舵机串接与 AIO45 焊接图](bom/README.md#wiring) · [官方知识库 Wiki ↗](https://wiki.oxbot.cn/)
3. **刷机与标定** —— 刷入主控固件并向 `0` 号槽装入步态；将机器鸭卡入站姿支架并推入颈部标定夹具，在网页配置器完成 1 秒零点采样及「放平 + 低头」各 10 秒的 IMU 标定。
   → [网页配置器使用指南](dashboard/README.md) · [固件构建与首次刷写](firmware/README.md)
4. **落地试走** —— 取下两件工装核对 15 轴实时姿态联动。摇杆回中、确认 `CH5` 关闭后再拨开 `CH5`：先在搀扶下验证 3 秒平滑站起与泄力，再放到平整地面行走、转向并拨开关触发新动作。
   → [ELRS 遥控通道映射与试走排障](firmware/README.md#first-walk)

---

## 系统架构与整机解剖

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/architecture-dark.zh.svg">
    <img src="README/assets/architecture-light.zh.svg" width="100%" alt="Oxbot Duck 50 Hz 片上推理与 15 槽卡带架构图">
  </picture>
</p>

- **单缓冲区动态切槽**：片内开辟 `448 KB` SRAM 推理区，平时常驻 `0` 号槽步态；触发技能或摔倒自起时约 `75 ms` 从片外 Flash 读入目标模型，执行完成并确认站稳后自动切回步态。
- **片上自检与多重保护**：每次写入新模型，固件先校验 CRC-32 并跑完前向自检向量才允许上力；运行中持续监控 `6.6 V` 欠压（尝试坐下后泄力播报）、关节窗口越界、起身堵转与遥控失联。
- **Duck V1 标准套件**：FLOW AIO45 独立运行步态，默认通过 UART7 驱动 YX9100-16P 音频板。按[标准物料清单](bom/README.md#purchased)即可开始复刻。
- **Duck V1 可选 DIY 扩展**：沿用同一套机身和主控固件。需要视觉、ToF 或双麦收音时，请另购 Radxa ZERO 3W（RK3566）及配件，自行装配、接线并安装网关软件。[扩展采购清单](bom/README.md#radxa-bom) · [安装指南](radxa/README.md)
- **Duck V2（规划中）**：下一代将采用其他主控板，并相应调整机械结构和硬件。当前公开的 BOM、打印件与 AIO45 固件适用于 Duck V1。[硬件代际与兼容范围](README/hardware-versions.md)

<details>
<summary><strong>展开查看：FLOW AIO45 + RK3566（Radxa ZERO 3W）DIY 扩展接线（自购、自装）</strong></summary>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/radxa-wiring-dark.svg">
    <img src="README/assets/radxa-wiring-light.svg" width="100%" alt="FLOW AIO45 与 Radxa ZERO 3W + ReSpeaker 双麦扩展板 + IMX219 相机 + VL53L5CX 测距协同拓扑图">
  </picture>
</p>

<p align="center">
  <sub>详细 40 针引脚表、一键安装脚本、封闭鸭头 30 分钟 CPU+NPU 散热基准与 Python 协同 SDK 见 <a href="radxa/README.md"><strong><code>radxa/README.md</code></strong></a> · 增配物料清单见 <a href="bom/README.md#radxa-bom"><strong><code>bom/README.md#radxa-bom</code></strong></a>。</sub>
</p>

</details>

<details>
<summary><strong>展开查看：Duck V1 整机硬件解剖与关键指标图</strong></summary>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/hero-anatomy-dark.zh.webp">
    <img src="README/assets/hero-anatomy-light.zh.webp" width="100%" alt="Duck V1 整机硬件解剖与关键指标">
  </picture>
</p>

</details>

<details>
<summary><strong>展开查看：Duck V1 与原版 Pollen Robotics Microduck 的技术差异</strong></summary>

<br>

| 维度 | 原版 Microduck | Duck V1 |
| --- | --- | --- |
| **实时主控** | 机载 RK3566 运行 Linux，`robotd` 服务执行策略 | `FLOW AIO45`（`AT32F435`）裸机 C11 独立运行 50 Hz 控制环 |
| **机身与舵机** | 原版打印结构 + Dynamixel XL330 系列舵机 | 39 件打印件（统一 `PT2×6` 螺丝）+ 15 只飞特 `HD-1910-C001`；仿真对齐实测惯量 |
| **训练与部署** | Microduck RL 导出 ONNX，由 Linux 文件系统加载 | 保留全部上游工作流，新增 14 个 Oxbot 任务；Chrome 在线量化写入 15 个片外槽位 |
| **操控与标定** | 游戏手柄、配套应用与 `robotctl` 工具 | 板载 ELRS 接收机；桌面 Chrome 经 USB / 蓝牙完成设 ID、三维引导标定、遥控与换模型 |
| **头部外设** | 摄像头、ToF 测距、NFC、扬声器 | Duck V1 标准套件配 `YX9100-16P` + `2030` 喇叭；可选 DIY 扩展需自行购买并安装 `Radxa ZERO 3W (RK3566)` + 双麦 HAT + `IMX219` 相机 + `VL53L5CX` ToF + `2507` 风扇（[`radxa/`](radxa/README.md)） |

详细架构与上游演进溯源：[固件职责对照](README/firmware-upstream.md) · [强化学习工程对照](README/rl-upstream.md)

</details>

---

## 开发者指南：训练新动作，或编写上位机

### 1. 三步训练并换装自定义策略

[`rl/`](rl/README.md) 基于 `mjlab` 与 `rsl_rl` 预置了 **[14 个 Oxbot 任务配方](rl/README.md#tasks)**，仿真外壳网格、鞋底碰撞凸包、约 `830 g` 实测连杆惯量与飞特 `HD-1910` 执行器动力学均同实机对齐。以训练啄地动作为例（[`oxduck_pick_env_cfg.py`](rl/src/mjlab_microduck/tasks/oxduck_pick_env_cfg.py)）：

```sh
cd rl && uv sync --locked

# 1. 启动训练（无 GPU 做链路冒烟可改传：--gpu-ids None --env.scene.num-envs 64 --agent.max-iterations 5）
uv run train Mjlab-GroundPick-Flat-OxDuck --gpu-ids 0 --env.scene.num-envs 4096

# 2. 导出带观测归一化的 ONNX（61 输入 → 4 层 Gemm/ELU → 14 输出），并与检查点逐拍核对数值误差
uv run scripts/export.py Mjlab-GroundPick-Flat-OxDuck --checkpoint-file <model.pt> --onnx-file pick.onnx --num-envs 1 --device cpu
uv run scripts/check_oxbot_onnx.py Mjlab-GroundPick-Flat-OxDuck pick.onnx --steps 100 --checkpoint <model.pt>
```

**3. 一键刷入动作槽**：打开网页配置器「**模型 → 自己训练的动作**」，选择 `pick.onnx` 并套用「啄地」模板即可在浏览器内完成量化并经 USB 或蓝牙写入空闲槽位；偏好命令行也可通过 [`firmware/tools/export_model.py`](firmware/README.md#models) 打包后由 `onboard.py model upload` 上传。

### 2. 仓库目录与本地回归测试

```text
duck/
├── bom/                      # Duck V1 采购清单、打印分组表、15 舵机串接与 AIO45 焊接速查
│   └── STL/                  # 01–39 号整机打印件 + 40–41 号标定工装 + 结构件署名
├── firmware/                 # FLOW AIO45 裸机 C11 固件（AT32F435，CMake + Ninja）
│   ├── src/                  # 50 Hz 步态状态机、姿态估计、int8/fp16 推理器、片外存储与驱动
│   ├── policies/             # 7 份默认 ONNX 策略（走路、啄地、前滚翻、起身、坐站、兴奋、害羞）
│   ├── tools/                # onboard.py 上位机 CLI、export_model.py 量化打包与 DFU 刷写工具
│   └── docs/protocol.md      # USB / 蓝牙 / UART7 统一二进制协议规范（21 条命令完整字节表）
├── dashboard/                # 桌面 Chrome 网页配置器与三维教程（Web Serial / Web Bluetooth，端口 5173）
│   ├── assembly-tutorial/    # 同域六章 48 步三维语音装配教程（内嵌舵机设 ID 与标定台）
│   └── public/               # 固件镜像、12 款动作与 95 段音库；三维模型和教程音频由 CDN 提供
├── radxa/                    # 可选头部 RK3566 (Radxa ZERO 3W) 感知协同栈（双麦声卡/软件 I2C 驱动、相机/ToF 与 AIO45 控制 SDK）
│   ├── drivers/              # Armbian / Radxa 官方系统设备树 Overlay 与 TLV320AIC3x / i2c-gpio DKMS 源码
│   └── src/oxduck_radxa/     # 1.5 Mbaud OX 协议客户端、10 Hz DRIVE 会话、95 段动作配音同步器、相机与 ToF 封装
├── rl/                       # 强化学习训练工程（Python 3.12 + uv + mjlab + rsl_rl）
│   └── src/mjlab_microduck/  # 当前与历史 Oxbot MJCF 模型、HD-1910 参数与 14 个注册任务
└── README/                   # Bento 视觉卡片、明暗自适应矢量图表（assets/）与上游差异文档
```

| 模块 | 本地构建与回归测试入口 |
| --- | --- |
| **板载固件** [`firmware/`](firmware/README.md) | `cd firmware && python3 scripts/fetch_deps.py && cmake --preset host && cmake --build --preset host && ctest --preset host` |
| **网页配置器与三维教程** [`dashboard/`](dashboard/README.md) | `cd dashboard && npm ci && npm run lint && npm test && npm run dev` |
| **RK3566 感知协同大脑** [`radxa/`](radxa/README.md) | `uv run --no-project --with pytest pytest radxa/tests -v`（板端一键部署：`cd radxa && sudo sh install.sh`） |
| **强化学习工程** [`rl/`](rl/README.md) | `cd rl && uv sync --locked && uv run --locked --with pytest pytest tests/` |

---

## 致谢与许可证

Oxbot Duck 的整机形态与强化学习训练框架源自 Pollen Robotics 的开源项目 [Microduck](https://github.com/pollen-robotics/microduck) 与 [Microduck RL](https://github.com/pollen-robotics/microduck_rl)，谨向 Pollen Robotics 团队致谢。

仓库内各模块分别适用如下许可条款：

- **RL 代码与 MJCF 描述**：沿用上游 [Apache License 2.0](rl/LICENSE)，保留原始版权与 [NOTICE 声明](rl/NOTICE)。
- **机械结构、打印 STL 及衍生仿真网格**：采用 [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt)（署名—非商业性使用—相同方式共享）。分享或改编时请保留原作者署名、说明修改并以相同许可分发，详见 [结构件署名](bom/STL/ATTRIBUTION.md) 与 [上游模型适用范围](rl/LICENSE-MODELS.md)。
- **FLOW AIO45 原创固件与 RK3566 协同组件**：采用 [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt)；第三方 MCU 库声明见 [固件随附许可](firmware/LICENSES.txt)，RK3566 设备树 Overlay（MIT）与外编 Linux 内核驱动模块（GPL-2.0）边界见 [radxa 许可说明](radxa/LICENSES.md)。
- **网页配置器与自训模型**：Oxbot Duck 原创配置器及装配教程代码、随附 ONNX 权重和转换后的板用模型采用 [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt)。第三方依赖、商标、宣传素材和 CDN 托管资源另循各自的权利声明。
- **出厂音库**：音库第 `009–095` 首源自 Pollen Robotics（Apache-2.0），第 `001–008` 首中文系统提示音不适用 Apache 许可，详见 [音库署名说明](dashboard/public/sounds/NOTICE.txt)。
