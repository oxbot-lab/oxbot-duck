<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../README/assets/oxbot-duck-logo-dark.png">
  <img src="../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# Oxbot Duck 网页配置器
**Browser Configurator, ONNX Quantizer & Developer Docs**

`桌面 Chrome 即开即用` · `Web Serial (USB) + Web Bluetooth + 局域网网关` · `浏览器内 ONNX 量化` · `12 款内置动作库`

<p>
  <a href="https://duck.oxbot.cn/"><strong>打开网页配置器 ↗</strong></a> ·
  <a href="assembly-tutorial/README.md">三维装配教程</a> ·
  <a href="../firmware/README.md">配套 AIO45 固件</a> ·
  <a href="https://duck.oxbot.cn/#/tool/sound">试听出厂叫声</a>
</p>

<p>
  <sub><a href="../README.md">← 返回中文首页</a> · <a href="../README.en.md" lang="en">English Home</a></sub>
</p>

</div>

---

**Duck V1 标准套件**使用 FLOW AIO45。桌面 Chrome 通过 USB 或板载蓝牙即可设置舵机 ID、标定关节与 IMU、遥控和安装模型。局域网连接与头部感知面板用于**可选 DIY 扩展**：用户另购 RK3566、传感器及配件并自行装好网关后，控制页按实际检测结果显示相机、ToF、音频和 Wi-Fi。[扩展件清单](../bom/README.md#radxa-bom) · [网关安装](../radxa/README.md)

The Duck V1 standard kit uses USB or onboard Bluetooth. LAN and head sensing require a separately purchased and user-installed RK3566 companion and peripherals. The control page shows the devices detected by that gateway.

---

## 1. 功能模块一览 · Feature Matrix

| 使用场景 | 模块 | 功能说明 |
| --- | --- | --- |
| **状态与遥控** | **概览 · 控制 · 遥控器** | 实时显示状态机、停止原因、电池电压与历史掉压、15 轴角度/温度/负载及 ELRS 通道；支持网页摇杆与动作按钮无线操控；控制主界面按设备探测结果直接显示头部感知面板。经 RK3566 网关连接时可使用 **第一视角实时视频流（IMX219）**、**多区激光测距热力图（VL53L5CX）**、**双麦风扇降噪收音与回放（ReSpeaker HAT）** 及 **蓝牙/局域网 Wi-Fi 配网**。 |
| **装调与标定** | **设置舵机 · 三维引导标定** | 装机时逐只分配舵机 ID 并检测三路串接连通；配合站姿支架与颈部夹具引导完成 1 秒零点采样、放平/低头各 10 秒 IMU 标定及三维实时联动核验。 |
| **动作与声音** | **模型库 · 声音 · 写入音频板** | 一键安装/更新内置 **12 款动作模型**，或在「**自己训练的动作**」中将 `.onnx` 本地量化打包写入槽位；连接页免连机即可试听叫声、将 `YX9100-16P` 音频板自身 USB 口插电脑（约 `4 MB` U 盘）一键写入并校验 95 段出厂音库，或配置动作配音混搭。 |
| **固件维护** | **主控固件更新 · USB 救回主控** | 已连接时支持经 USB（WebUSB DFU）或蓝牙芯片桥接更新主控固件；主控无响应、刷写中断或板上仍为出厂 Betaflight 时，可在连接页「用 USB 救回主控板」按住 `BOOT` 键插 USB 直接刷入机器鸭固件。 |
| **扩展与开发手册** | **外接设备 · 内置开发文档** | 将主控背面 GPS 座（`UART7`）切换为外接开发板模式（最高 `1.5 Mbaud`，可直接对接同仓 **[RK3566 头部协同大脑](../radxa/README.md)**）；连上机器鸭后在左侧栏随时查阅中英双语 **开发文档**（接线扩展、音频板、AIO45 引脚图与二进制通信协议；本地开发时也可访问 `#/tool/devGuide` 免连机查阅）。 |

### 局域网连接与头部感知

进入「控制」即可操作运动与已探测到的感知设备。直连 AIO45 时只显示运动控制；连上 RK3566 后，页面顶部的头部感知分组自动显示可用的相机预览与 ToF 测距。系统状态、旋转设置、音频自检和配网可在「设备设置与诊断」中展开。旧感知书签会转到 `#/drive`。ToF 热力图按当前头部安装方式默认旋转 180°，相机默认 90°；已手动保存方向的网关沿用其设置。

局域网短暂中断时，配置器在原页显示重连提示，并对原网关最多重试三次。恢复前会重新读取 AIO45 的序列号；成功后仍在原页，网页控制从松力、摇杆居中及无动作的状态重新开始。若无法恢复，回到连接页重新选择。可在重连期间点击「断开」取消。同一标签页刷新后也会尝试重新识别上次手动连接的机器鸭；主动断开会清除该记录。

Control automatically shows detected head peripherals alongside motion controls. ToF defaults to 180° and the camera to 90°. A brief LAN interruption preserves the current view while the configurator reconnects to the same board. Motion commands are reset on recovery.

---

## 2. 本地启动 · Run Locally

需要 **Node.js 26**（或满足 `.npmrc` 引擎约束的 `Node.js ^22.22.2 || ^24.15.0 || >=26.0.0`）、**npm** 与**桌面版 Chrome**（Web Serial / Web Bluetooth 仅在 `localhost` / `127.0.0.1` 或 `https://` 安全上下文下开放；蓝牙连接要求板载 ESP32-C2 已刷好出厂 `Oxbot Duck` 蓝牙固件 `0.1.1+`，USB 与蓝牙下全部功能页均可用）：

```sh
cd dashboard
npm ci
npm run dev
```

打开 **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)**（本地部署既满足 Chrome 安全上下文以同时开启 USB、蓝牙与局域网连接，又支持通过内置 mDNS 插件自动扫出同一局域网或 USB 直连的 RK3566 设备列表）；无实机调试界面时可直接打开 **[模拟 USB (`?demo`)](http://127.0.0.1:5173/?demo)**、**[模拟蓝牙 (`?demo=ble`)](http://127.0.0.1:5173/?demo=ble)** 或 **[模拟 RK3566 局域网网关 (`?demo=lan`)](http://127.0.0.1:5173/?demo=lan)**。

### 同域三维交互装配教程 · Same-Origin 3D Assembly Tutorial

[三维交互装配教程](assembly-tutorial/README.md)位于 `dashboard/assembly-tutorial/`，通过 Vite 多页面入口与配置器同包构建、共享协议栈与标定代码：
- **本地开发**：启动 `npm run dev` 后可直接从配置器连接页点入，或直接访问 **[http://127.0.0.1:5173/assembly-tutorial/index.html](http://127.0.0.1:5173/assembly-tutorial/index.html)**；
- **生产构建**：一次 `npm run build` 同时在 `dist/` 下产出配置器（`dist/index.html`）与装配教程（`dist/assembly-tutorial/index.html`），天然共享同一 Origin 的主控解锁记录。

---

## 3. 代码检查、测试与生产构建 · Test, Build & Protocol Parity

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm run preview
```

- **固件与前端逐字节互验**：Vitest 测试（含局域网/蓝牙扩展通道、头部感知、装配教程实操、时间轴及可选的 CDN 素材校验）会自动读取同仓 [`../firmware/policies/`](../firmware/policies/) 的 7 份默认 ONNX，验证浏览器 TypeScript 量化结果与 `public/models/*.bin` 逐字节一致；同时读取 [`test/fixtures/`](test/fixtures/README.md) 中的固件导出向量，核对全部 21 条命令、状态码、偏移表与内置协议文档完全对齐（协议改动时的向量刷新命令见 [`test/fixtures/README.md`](test/fixtures/README.md)）。
- **静态构建产物**：生产构建输出至 `dist/`（含 `dist/assembly-tutorial/`），随包内置主控固件镜像（`1.0.0`）、12 款动作模型、95 段出厂音库，以及自动汇总的 `THIRD-PARTY-LICENSES.md` 与 `MESHOPTIMIZER-LICENSE.txt`。

---

<p align="center">
  <sub><a href="../firmware/docs/protocol.md">固件通信协议</a> · <a href="test/fixtures/README.md">协议测试向量</a> · <a href="public/sounds/NOTICE.txt">出厂音库署名</a> · <a href="public/firmware/LICENSES.txt">随附固件许可</a></sub>
</p>

## 在线素材与许可 · Media and licensing

整机与装配教程的三维模型、教程旁白及提示音从 Oxbot CDN 加载，需要联网。可在本地提供 `cdn/oxbot-duck/v1/` 镜像，运行完整的模型和旁白校验。Online access is required for 3D previews and tutorial audio.

[网页配置器及自训模型许可 / Configurator and policy license](public/LICENSE.txt) · [音库来源 / Audio credits](public/sounds/NOTICE.txt)
