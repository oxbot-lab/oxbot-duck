<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../README/assets/oxbot-duck-logo-dark.png">
  <img src="../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# FLOW AIO45 板载固件
**50 Hz Bare-Metal Onboard RL Firmware**

`AT32F435 (Cortex-M4F)` · `C11 裸机 50 Hz 控制环` · `15 个片外模型槽` · `USB / 蓝牙 / UART7 统一协议`

<p>
  <a href="#build"><strong>构建与主机测试</strong></a> ·
  <a href="#setup">首次刷写</a> ·
  <a href="#models">模型槽与 ONNX 打包</a> ·
  <a href="#first-walk">遥控通道与试走</a> ·
  <a href="docs/protocol.md">二进制通信协议</a>
</p>

<p>
  <sub><a href="../README.md">← 返回中文首页</a> · <a href="../README.en.md" lang="en">English Home</a> · <a href="../README/firmware-upstream.md">与原版 Microduck 运行时对照</a></sub>
</p>

</div>

---

**适用机型 / Hardware:** Duck V1 · FLOW AIO45 (AT32F435)。标准套件可独立运行本固件。RK3566 为用户自购、自装的外接板，不参与标准套件的步态推理。This firmware targets Duck V1; the RK3566 companion is an optional DIY addition. [硬件版本](../README/hardware-versions.md)

这是运行在 **FLOW AIO45** 飞控板上的 Oxbot Duck 机载裸机固件。`AT32F435` 以 **50 Hz**（每 `20 ms` 一拍）读取板载 `ICM-42688-P` 惯导与 15 只飞特 `HD-1910` 舵机反馈，将 61 维观测量送入片内 `448 KB` SRAM 推理区算出 14 个受控关节目标；第 15 只舵机（ID `34`）独立驱动鸭嘴开合。策略训练在电脑端进行，实时平衡、跌倒自起、动作切槽与欠压保护全部由这一份 C11 固件独立完成。

Bare-metal C11 firmware for the `FLOW AIO45` (`AT32F435`). Executes `61 → 14` quantized MLP policies at 50 Hz, drives 15 `FEETECH HD-1910` servos over a 1 Mbaud half-duplex bus, accepts ELRS (CRSF) radio control, and exposes a unified 21-command binary protocol over USB-C, BLE, and `UART7`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/bento-core-dark.zh.webp">
    <img src="../README/assets/bento-core-light.zh.webp" width="100%" alt="FLOW AIO45 三板合一：主控板 50 Hz、舵机调试板 USB/BLE、供电板 3 路总线">
  </picture>
</p>

---

<a id="build"></a>

## 1. 构建与主机测试 · Build & Host Tests

从仓库根目录进入 `firmware/`。主机侧构建与单元测试需要 **Git**、**CMake 3.25+**、**Ninja**、**Python 3** 和 **uv**；交叉编译板载镜像另需 `arm-none-eabi-gcc` 工具链（含 `objcopy`、`size` 与 `libgcc`）。`scripts/fetch_deps.py` 按 [`dependencies.lock`](dependencies.lock) 拉取锁定提交的雅特力固件库。

```sh
cd firmware
python3 scripts/fetch_deps.py

# 1) 交叉编译 FLOW AIO45 内部 Flash 固件镜像
cmake --preset flow-aio45
cmake --build --preset flow-aio45

# 2) 构建并运行 17 项主机侧单元测试（含 ASan/UBSan 与协议编解码互验），量化打包 7 份默认策略
cmake --preset host
cmake --build --preset host
ctest --preset host --output-on-failure
cmake --build --preset host --target models
```

| 构建产物 · Artifact | 说明 · Purpose |
| --- | --- |
| `build/flow-aio45/duck-onboard.bin` | 刷入 AIO45 内部 Flash 的主控固件镜像 |
| `build/flow-aio45/build-info.txt` | 固件版本、Git 提交指纹、编译开关与默认标定 SHA-256 |
| `build/models/*-int8-g32.bin` | 可按槽独立写入片外 `W25Q64` Flash 的 7 份默认策略镜像 |

---

<a id="setup"></a>

## 2. 首次刷写与配置 · First Setup

1. **连接主控**：用 USB-C 数据线将 FLOW AIO45 接到电脑（若 Chrome 正开着[网页配置器](../dashboard/README.md)占用串口，命令行会报 `Resource busy`，先关掉对应标签页）。已装本固件的板子可读回设备身份：
   ```sh
   uv run --no-project --with pyserial python tools/onboard.py info
   ```
2. **DFU 刷入主控固件**：确认机器鸭处于**松力**状态并安装 `dfu-util`，执行 `cmake --build --preset flow-aio45 --target flash`。首次从 Betaflight 等飞控固件切入时，**按住板上 `BOOT` 键再插 USB** 进入芯片 ROM DFU（`2E3C:DF11`），或直接在网页配置器引导刷入。
3. **装入 `0` 号槽主步态**：片外 8 MB Flash 共 15 个模型槽（`0` 号槽固定存步态，`1–14` 号槽存动作）。松力状态下上传默认走路模型并核对状态：
   ```sh
   uv run --no-project --with pyserial python tools/onboard.py model upload build/models/walk_ox1120_8000-int8-g32.bin
   uv run --no-project --with pyserial python tools/onboard.py model show
   ```
4. **对频与三维标定**：
   - ELRS 3.x 接收机对频：松力时运行 `uv run --no-project --with pyserial python tools/onboard.py rx-bind`（或在配置器「遥控器」页点对频）。
   - 对照 [舵机串接与焊接图](../bom/README.md#wiring) 确认 15 轴编号后，套上站姿支架与颈部夹具，在[网页配置器](../dashboard/README.md)或通过 `tools/onboard.py calib` 完成零点与两步 IMU 标定。

---

<a id="models"></a>

## 3. 片外模型槽、默认策略与自定义 ONNX 转换 · Model Slots & Policies

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/radio-flash-dark.svg">
    <img src="../README/assets/radio-flash-light.svg" width="100%" alt="ELRS 遥控器通道映射与 8 MB W25Q64 片外存储分区图">
  </picture>
</p>

[`policies/`](policies/) 随附 **7 份默认 ONNX 源码权重**（网页配置器 `dashboard/public/models/` 另内置咯咯笑、扭屁股、神气、哼和 18.3 秒跳舞共 12 款板用镜像）：

| 推荐槽位 | 策略文件 (`policies/`) | 触发与结束规则 · Runtime Rule | 推荐通道 |
| :---: | --- | --- | :---: |
| `0` | [`walk_ox1120_8000.onnx`](policies/walk_ox1120_8000.onnx) | `CH5` 站起后跟随摇杆行走（常驻 `448 KB` SRAM） | `CH5` 总开关 |
| `1` | [`pick_ox1120_7500.onnx`](policies/pick_ox1120_7500.onnx) | 手动开关，相位驱动 `3.6 s`（前 `1.6 s` 自动张嘴） | `CH7` |
| `2` | [`roll_ox1119_8000.onnx`](policies/roll_ox1119_8000.onnx) | 手动开关，前滚翻后站稳结束（最短 `1.9 s`，最长 `5.0 s`） | `CH10` |
| `3` | [`getup_ox1123_5750.onnx`](policies/getup_ox1123_5750.onnx) | 机身倾角 > `55°` 连续 8 拍判定摔倒后自动触发，站稳结束 | 自动触发 |
| `4` | [`sit_ox1119_4999.onnx`](policies/sit_ox1119_4999.onnx) | 开关按住期间保持坐姿，拨关且双膝回站姿后交回行走 | `CH6` |
| `5` | [`excited_ox1120_2250.onnx`](policies/excited_ox1120_2250.onnx) | 手动开关，`3.0 s`（150 拍）相位表情动作 | `CH11` |
| `6` | [`shy_ox1120_2750.onnx`](policies/shy_ox1120_2750.onnx) | 手动开关，`3.5 s`（175 拍）相位表情动作 | `CH9` |

训练出自己的兼容 ONNX（`Sub → Div → 4×Gemm/ELU`，`61 → 14`）后，除了在网页配置器「**模型 → 自己训练的动作**」一键刷入外，也可用命令行量化打包并上传至空闲动作槽：

```sh
uv run --no-project --with numpy --with onnx python tools/export_model.py \
  --onnx /path/to/my_pick.onnx --action pick --weights int8-g32 \
  --name "pick my_pick" --image --out build/models/my_pick.bin

uv run --no-project --with pyserial python tools/onboard.py model upload build/models/my_pick.bin
```

---

<a id="first-walk"></a>

## 4. 遥控首次试走与排障 · First Walk & Troubleshooting

1. **悬空/搀扶核验**：拆下站姿支架与颈部夹具，用手轻扶机身，将 **`CH5` 拨到关**，`CH1`（横移）、`CH2`（前后）、`CH4`（转向）摇杆全部回中（`CH3` 油门轴不参与控制）。
2. **站起与松力测试**：确认接收机连上后拨开 `CH5`，机器鸭会在约 `3 秒` 内平滑站起；扶稳机身再将 `CH5` 拨回关，确认 15 只舵机正常泄力。
3. **落地行走与触发动作**：放到平整防滑地面，摇杆回中后再次打开 `CH5`。站稳后轻推 `CH2` 前进（最高 `0.20 m/s`）、回中停步，再用 `CH4` 测试转向、用 `CH1` 测试横移。行走满 `1 秒` 且摇杆回中时，拨动 `CH6`/`CH7` 等动作开关即可触发对应技能。结束时先扶稳再关 `CH5`。

> **拨开 `CH5` 没有上力？** 在配置器概览页或运行 `uv run --no-project --with pyserial python tools/onboard.py status` 查看 `last_stop`（上次停止原因）：
> - `9`：拨开 `CH5` 时摇杆未回中（松开摇杆，把 `CH5` 拨关再重开）；
> - `10`：`0` 号槽未装入可用步态模型，或关节标定未加载；
> - `5`：板载 IMU 超过 `150 ms` 无新样本，或舵机总线断连；
> - `18`：电池电压不高于 `6.6 V` 触发欠压保护（请先给双 `18650` 充电）；
> - `7`：上力时舵机无应答（检查 XT30 电池是否插紧——USB 仅给主控供电，不给舵机供电）。

---

## 5. `tools/onboard.py` 常用命令与源码地图 · CLI & Source Map

`tools/onboard.py` 默认连接名为 `Oxbot Duck` 的 USB 串口；若通过背面 GPS 座 `UART7` 连接树莓派或头部 **[Radxa ZERO 3W（`RK3566` 协同大脑）](../radxa/README.md)**，加上 `--port /dev/ttyS4 --baud 1500000` 即可使用完全相同的子命令：

```sh
uv run --no-project --with pyserial python tools/onboard.py status    # 读取状态机、姿态、电压与停止原因
uv run --no-project --with pyserial python tools/onboard.py servos    # 松力时逐颗读取 15 只舵机位置/电压/温度
uv run --no-project --with pyserial python tools/onboard.py switches  # 查看或修改各动作模型的遥控通道绑定
uv run --no-project --with pyserial python tools/onboard.py aux       # 查看或切换背面 GPS 座 (UART7) 用途
uv run --no-project --with pyserial python tools/onboard.py stop      # 紧急广播松力 (DISARM)
```

| 目录 / 文件 | 核心职责 |
| --- | --- |
| [`src/main.c`](src/main.c) · [`src/runtime.c`](src/runtime.c) · [`targets/flow-aio45/`](targets/flow-aio45/) | 主循环节拍调度、板级引脚分配与链接脚本内存布局 |
| [`src/control/`](src/control/) · [`src/devices/`](src/devices/) | `int8/fp16` 片上推理、走路与动作状态机、姿态解算、配音调度、舵机/IMU/CRSF 驱动 |
| [`src/drivers/`](src/drivers/) · [`src/storage/`](src/storage/) | AT32 寄存器驱动（USB/BLE/UART/SPI）、片外 `W25Q64` 模型槽、标定与磨损均衡设置 |
| [`src/protocol/`](src/protocol/) · [`docs/protocol.md`](docs/protocol.md) | 三通道统一 `OX` 帧编解码、舵机总线租约仲裁与 21 条命令完整字节规范 |
| [`calibration/`](calibration/) · [`tests/`](tests/) | 编译期默认关节窗口与 IMU 标定、真板采样夹具与 17 项主机 CTest 回归测试 |

---

<p align="center">
  <sub><a href="LICENSES.txt">固件及第三方库许可声明</a> · <a href="docs/protocol.md">二进制通信协议规范</a> · <a href="../README.md">中文首页</a> · <a href="../README.en.md">English Home</a></sub>
</p>
