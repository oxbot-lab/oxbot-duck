<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../README/assets/oxbot-duck-logo-dark.png">
  <img src="../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# Duck V1 可选 DIY 扩展：RK3566 头部感知
**Radxa ZERO 3W Companion Brain, Audio/Vision/ToF Drivers & AIO45 Bridge**

`Radxa ZERO 3W (RK3566 + 0.8T NPU)` · `ReSpeaker 双麦声卡 HAT` · `IMX219 相机 + VL53L5CX 测距` · `UART7 1.5 Mbaud 分层控制`

<p>
  <a href="#hardware"><strong>硬件拓扑与针脚</strong></a> ·
  <a href="#install">一键部署</a> ·
  <a href="#cli">体检与协同服务</a> ·
  <a href="#sdk">Python 控制 SDK</a> ·
  <a href="#thermal">封闭鸭头散热基准</a>
</p>

<p>
  <sub><a href="../README.md">← 返回中文首页</a> · <a href="../README.en.md" lang="en">English Home</a> · <a href="../bom/README.md#radxa-bom">DIY 扩展件清单</a> · <a href="../firmware/README.md">配套 AIO45 固件</a></sub>
</p>

</div>

---

**本页仅适用于自行改装的 Duck V1。** RK3566 开发板与下列感知、音频、散热及连接配件不在标准套件内。用户需另购、自行安装并完成接线与软件配置。躯干内的 **[FLOW AIO45](../firmware/README.md)** 始终以裸机 **50 Hz** 独立负责姿态平衡、全向步态与 15 槽动作推理；当在头部装入 **Radxa ZERO 3W（`RK3566`）**、**ReSpeaker 2-Mics Pi HAT V2.0** 双麦声卡板、**`IMX219` 摄像头**、**`VL53L5CX` 多区测距模块**与 **`2507` 散热风扇**后，只需把 AIO45 背面 GPS 座（`UART7`）切为外接开发板模式（`1.5 Mbaud`），RK3566 即可作为高层感知大脑下发 `DRIVE` 运动指令、采集视觉/距离/双麦语音，并自动通过头部喇叭接管 95 段出厂动作配音与欠压语音告警。

Optional DIY expansion for Duck V1, purchased separately and installed by the builder. Companion software and drivers for **Radxa ZERO 3W (`RK3566`)** mounted inside the Duck V1 printed head (`01–39` require zero STL changes). `FLOW AIO45` keeps running the 50 Hz real-time balance & skill loop while RK3566 handles `IMX219` vision, `0.8 TOPS` NPU inference, `VL53L5CX` 4×4/8×8 ToF ranging, `TLV320AIC3104` dual-mic audio + synchronized 95-track duck calls, and 10 Hz `DRIVE` commands over `/dev/ttyS4 @ 1.5 Mbaud`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/radxa-wiring-dark.svg">
    <img src="../README/assets/radxa-wiring-light.svg" width="100%" alt="FLOW AIO45 与 Radxa ZERO 3W + ReSpeaker 双麦扩展板 + 相机 + ToF 硬件接线拓扑图">
  </picture>
</p>

---

<a id="hardware"></a>

## 1. 硬件拓扑与 40 针引脚分配 · Hardware & 40-Pin Map

`ReSpeaker 2-Mics Pi HAT V2.0` 直接插在 `Radxa ZERO 3W` 的 40 针排针上（会盖住整排插针，因此通往躯干 AIO45 的串口线与散热风扇电源线直接焊在 HAT 顶面对应焊点上）：

| 物理针号 / 接口 | 连接外设 | RK3566 复用功能 / 节点 | 关键接线与避坑说明 |
| --- | --- | --- | --- |
| **Pin 16**（RX）/ **Pin 18**（TX） | 躯干 `FLOW AIO45` 背面 GPS 座 | `UART4_M1`（`/dev/ttyS4`，`1.5 Mbaud`） | **交叉连接**：AIO45 `T7 (PB4)` → HAT **16 脚**；AIO45 `R7 (PB3)` → HAT **18 脚**；两板 `GND` 共地 |
| **Pin 3**（SDA）/ **Pin 5**（SCL） | 声卡芯片 `0x18` + `VL53L5CX` `0x29` | 软件 I²C `i2c-pin3-5`（`GPIO1_A0/A1`） | **严禁开硬件 `rk3568-i2c3-m0`**：3/5 脚硬件控制器 `I2C3` 在板上切在 `M1` 供 USB-C 芯片 `FUSB302 (3-0022)`，改用 `i2c-gpio` 可三者兼顾 |
| **Pin 12 / 35 / 38 / 40** | `TLV320AIC3104` 音频编解码器 | `I2S3_M0`（`SCLK / LRCK / SDI / SDO`） | HAT 自带 `24.576 MHz` 晶振作主时钟，RK3566 作从机收发；13 脚 `MCLK` 不占用 |
| **Pin 4**（5V）/ **Pin 9**（GND） | `2507` 5V 轴流风扇（必装） | 5V 常供（上电即转） | 6 脚 GND 被占用，接 **4 脚 + 9 脚**；若换 4 线 3.3V PWM 调速风扇，PWM 线可接 21 脚（`PWM12_M1`） |
| **HAT `J3`（Grove I²C 座）** | `VL53L5CX` 测距模块 | 连通 3/5 脚 `i2c-pin3-5`（地址 `0x29`） | `2.0 mm` 针距；自 Micro-USB 往 GP12 方向依次为 **`GND · 3.3V · SDA · SCL`**（`INT`、`LPn` 悬空即可） |
| **HAT `J2`（2P SPEAKER 座）** | 头部 `2030` 腔体喇叭 | `TPA2005D1` 桥式功放输出（`LOP/LOM`） | `2.0 mm` 2P 座：靠 Micro-USB 一侧为 **`SPK+`**，靠耳机孔一侧为 **`SPK−`**（桥式双输出，勿短接地） |
| **瑞莎 MIPI CSI 座** | `IMX219` 800 万像素摄像头 | `I2C2_M1 (2-0010)` + `rkisp_mainpath` | 使用 **22 针转 15 针同面排线**：瑞莎端金属触点朝下（贴主板），摄像头端触点朝向镜头板 PCB；务必**断电插拔** |

---

<a id="install"></a>

## 2. 一键安装与主控切换 · Setup & AIO45 Switching

### 第一步：将 FLOW AIO45 背面串口切为外接开发板模式

在桌面 Chrome 打开 **[网页配置器](https://duck.oxbot.cn/)**（经蓝牙或 USB 连接躯干主控）→ 进入左侧「**外接设备**」页，将背面 GPS 插座设为 **外接开发板（`1,500,000` baud）** 并保存（下一次上电生效）；也可在命令行执行：

```sh
cd firmware
uv run --no-project --with pyserial python tools/onboard.py aux computer 1500000
```

### 第二步：在 Radxa ZERO 3W 上一键安装驱动与协同服务

[`install.sh`](install.sh) 同时支持 **Armbian（`6.1.x-vendor-rk35xx`）** 与 **Radxa 官方 Debian 12 系统（`rsdk`）**。它会按需通过 DKMS 编译 `tlv320aic3x` 与 `i2c-gpio` 内核模块、编译设备树 Overlay、**先用 `fdtoverlay` 与当前底板 DTB 预演合并无误**后再原子更新启动配置，同时把 95 段出厂音库与 `oxduck-radxa` CLI 部署到 `/opt/oxbot-duck`：

```sh
cd radxa
sudo sh install.sh --enable-service --enable-usb-gadget
sudo reboot
```

> - `--enable-service`：开机自动启动 `oxduck-companion.service`（轻量纯接口网关，不在板上部署静态网页与三维资产）：对外仅暴露 `:8080` 协议/传感器 API（`/ws/bridge`、`/api/radxa/*`、mDNS `_oxbot_duck._tcp.local.`）与 BlueZ 蓝牙 `Oxbot Duck RK3566`（GATT `0xABF0/0xABF5`），供本地部署或服务器部署的网页配置器跨域调用，并由 ReSpeaker HAT 喇叭无缝接管全部 95 段动作配音与欠压告警。
> - `--enable-usb-gadget`：若系统尚未配置 USB OTG 网卡，自动启用 `CDC-ACM + CDC-ECM` 复合设备——用一根 USB-C 线插到 Mac / Linux 电脑即可免驱通过 `10.55.0.1` SSH 登录开发板。
> - 如需使用 `VL53L5CX` 多区测距阵列与双麦风扇谱降噪，在板上确认安装用户态依赖：`sudo apt-get update && sudo apt-get install -y python3-venv python3-dev g++ alsa-utils gstreamer1.0-tools gstreamer1.0-plugins-good gstreamer1.0-plugins-bad && pip3 install --break-system-packages smbus2 vl53l5cx-ctypes pyserial`（或装入独立 `venv`）。

---

<a id="cli"></a>

## 3. `oxduck-radxa` 体检与常用命令 · Diagnostics & CLI

重启开发板后，普通用户（`radxa`）即可直接运行全套诊断与操控命令（串口协议层内置 POSIX `termios` `1.5 Mbaud` 零依赖后备实现，未装 `pyserial` 也能直连 AIO45）：

```sh
# 1) 全外设一键体检（SoC/NPU 频率温度、软件 I2C、FUSB302、声卡、IMX219 相机、VL53L5CX 芯片 ID 与 AIO45 串口）
oxduck-radxa doctor

# 2) 经 /dev/ttyS4 (1.5 Mbaud) 读取 FLOW AIO45 固件版本、步态状态、电池电压与 15 个模型槽
oxduck-radxa status

# 3) 测试 ReSpeaker 声卡：自动初始化 ALSA 混音增益、播放第 028 首鸭叫，并录制 3 秒双麦立体声（自动裁除上电直流冲击并消除 2507 风扇噪声）
oxduck-radxa audio-test --track 28 --record /tmp/mic_check.wav --seconds 3

# 4) 从头部 IMX219 摄像头抓取一张 1920×1080 自动曝光 JPEG 画面
oxduck-radxa snap --out /tmp/head_view.jpg

# 5) 读取 VL53L5CX 4×4 阵列测距网格（15 Hz，单位 mm）
oxduck-radxa tof --res 4 --hz 15 --frames 5

# 6) 经串口让机器鸭站起、以 40% 速度前进 2 秒后平滑松力（随时可传 --disarm 紧急断力）
oxduck-radxa drive --forward 40 --seconds 2.0

# 7) 感知运动闭环示例：行走中实时用 VL53L5CX 检测前方 ≤ 220 mm 障碍物，遇障自动鸣叫并原地转向避开
oxduck-radxa demo-avoid --threshold-mm 220 --speed 45 --seconds 20

# 8) 前台运行轻量硬件 API 网关（:8080 WebSocket/MJPEG/RPC + mDNS + 蓝牙 Oxbot Duck RK3566 GATT 0xABF0/0xABF5）
sudo oxduck-radxa gateway --port /dev/ttyS4 --baud 1500000 --http-port 8080
```

---

<a id="sdk"></a>

## 4. Python 分层协同控制 SDK · Companion Python API

在自定义视觉追踪、语音助手或大模型 Agent 中，直接导入 `oxduck_radxa` 即可同时操控移动底盘与头部传感器（[`DriveSession`](src/oxduck_radxa/aio45.py) 会在后台以 `10 Hz` 自动维护协议要求的 `stand=False` 预置帧与 `100 ms` 续租心跳，退出上下文时自动安全泄力）：

```python
import time
from pathlib import Path
from oxduck_radxa import Aio45Client, AudioController, CameraCapture, DriveSession, TofSensor

audio = AudioController()
audio.configure_mixer()
camera = CameraCapture()

with Aio45Client(port="/dev/ttyS4", baud=1_500_000) as aio, TofSensor(resolution=4, hz=15) as tof:
    with DriveSession(aio) as duck:
        duck.stand_up()
        time.sleep(3.2)                          # 等待 AIO45 完成 3 秒平滑站起

        camera.capture_jpeg(Path("/tmp/look.jpg"))
        audio.play_track(28)                     # 播放打招呼鸭叫

        for _ in range(50):                      # 约 5 秒闭环巡航
            if tof.read_frame().obstacle_ahead(threshold_mm=220):
                duck.set_velocity(forward=0, turn=55)
            else:
                duck.set_velocity(forward=45, turn=0)
            time.sleep(0.1)
        # 退出 with 块时自动发送 stand=False 安全松力
```

---

<a id="thermal"></a>

## 5. 封闭鸭头散热实测基准 · Head Thermal Benchmark

`Radxa ZERO 3W` 与 `ReSpeaker HAT` 叠装在紧凑头壳内时，**内部空间无法容纳金属散热片，必须安装 `2507` 5V 排风风扇**（紧贴头壳顶部斜筋格栅窗）。使用 [`thermal/thermal_test.py`](thermal/thermal_test.py) 在合盖装机状态下连续满载 **30 分钟**（同时以 `20 Hz` 轮询 AIO45 串口验证通信稳定性）的实测对比如下：

| 测试工况（合盖装入鸭头 + 盖上声卡 HAT） | 4 核 CPU 频率 | RK3566 NPU 负载 | 稳态 / 最高温度 | 降频情况 | 30 分钟算力保持率 | 20 Hz 读 AIO45 失败率 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **无风扇裸板**（仅 4 核 CPU `matrixprod`） | `1800 → 1252 MHz` | 关闭 | `83.6°C` / `85.0°C` | 满载 **32 秒**起持续限速 | `60%`（掉速 40%） | `0.48%`（171 次超时） |
| **装 `2507` 风扇**（仅 4 核 CPU 满载） | 全程 **`1800 MHz`** | 关闭 | `73.0°C` / `75.6°C` | **0 降频**（距 81°C 压频线余 ~5°C） | **`100%`** | `0.02%`（仅 8 次） |
| **装 `2507` 风扇**（4 核 CPU + **NPU YOLOv8 双进程**） | 全程 **`1800 MHz`** | `600 MHz`（**22.5 FPS** 恒定） | `78.0°C` / `78.8°C` | **0 降频**（距 81°C 压频线余 ~2.5°C） | **`100%`** | `0.10%`（中位耗时 `9.7 ms`） |

> **系统刷机提示**：若使用早期 `Armbian 26.2.1` 镜像，其开机优化脚本会在启动头几秒重写 `/boot/armbianEnv.txt`，因此**刚通电 1 分钟内切勿直接拔电池**，断电前请先执行 `sudo poweroff`（`Armbian 26.8+` 与 Radxa 官方 `rsdk` 无此问题）。

### 紧贴 `2507` 风扇的双麦收音降噪基准

由于 `2507` 轴流风扇紧挨 `ReSpeaker 2-Mics Pi HAT V2.0` 的双 MEMS 麦克风，原始收音中同时包含 `< 210 Hz` 低频风压湍流与 `438 / 859 / 1938 / 4281 Hz` 扇叶谐波（本底 `-29.5 dBFS`）。[`AudioController`](src/oxduck_radxa/audio.py) 采用 **`TLV320AIC3104` 硬件高通（`ADC HPF = 0.0125xFs`，`PGA = 72` / `+36 dB`，关闭无门限硬件 `AGC`）+ 线性相位 FIR 与 WebRTC 多频带谱降噪管线**（`210 Hz` 线性相位 FIR 高通 + `4050–4550 Hz` 线性相位 FIR 陷波切除 `4.28 kHz` 扇叶尖峰同时完整保留 `4.6–7.5 kHz` 齿音清晰度 + `webrtcdsp` 极高档维纳谱降噪 + `10 ms` 平滑包络软门限与最高 `4.8×` 远距人声自动均衡，彻底规避逐采样波形塑形带来的过零毛刺）：

| 实机闭环测试工况（`16 kHz` 双麦立体声） | 原始直录（仅硬件 `200 Hz` HPF） | 五级谱降噪与软限幅管线 | 实测改善幅度 |
| --- | :---: | :---: | :---: |
| **`2507` 风扇空转本底** | `RMS 1102.5`（`-29.5 dBFS`） | **`RMS 12.8`（`-68.1 dBFS`）** | **`-38.7 dB`**（低频 `< 220 Hz` 抑制 `> 85 dB`） |
| **近距正常人声** | `-16.1 dBFS` / `SNR +13.4 dB` | **`-10.9 dBFS` / `SNR +57.2 dB`** | 信噪比 **`+43.8 dB`**（峰值 `-1.6 dBFS`，`0` 削波） |
| **中距人声（`-6 dB`）** | `-23.9 dBFS` / `SNR +5.6 dB` | **`-20.0 dBFS` / `SNR +48.2 dB`** | 信噪比 **`+42.6 dB`**（`0` 削波） |
| **远距轻声（`-12 dB`）** | `-27.5 dBFS` / `SNR +1.9 dB` | **`-27.6 dBFS` / `SNR +40.6 dB`** | 信噪比 **`+38.7 dB`**（`100%` 音节保留，`0` 削波） |

---

## 6. 本地协议互验与单元测试 · Unit Tests

无需连接硬件，在开发机上即可运行单元测试（自动读取 [`../dashboard/test/fixtures/duck-onboard-vectors.json`](../dashboard/test/fixtures/duck-onboard-vectors.json) 与 [`../firmware/sounds/factory-v1.json`](../firmware/sounds/factory-v1.json)，逐字节校验 Python `OX` 协议编解码、`DRIVE` 安全预置帧状态机、`CueFollower` 动作配音轮播及外设发现逻辑）：

```sh
uv run --no-project --with pytest pytest radxa/tests -v
```

---

<p align="center">
  <sub><a href="LICENSES.md">模块与 DKMS 驱动许可证说明</a> · <a href="../firmware/docs/protocol.md">AIO45 二进制通信协议</a> · <a href="../bom/README.md">物料与接线清单</a> · <a href="../README.md">中文首页</a> · <a href="../README.en.md">English Home</a></sub>
</p>
