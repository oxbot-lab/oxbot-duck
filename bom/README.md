<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../README/assets/oxbot-duck-logo-dark.png">
  <img src="../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# Duck V1 物料清单与装配指南
**Parts, 3D Prints, and Wiring Reference**

`39 件打印机身 + 2 件工装` · `15 × HD-1910 总线舵机` · `14 颗轴承` · `全机唯一 PT2×6 结构螺丝`

<p>
  <a href="#purchased"><strong>单台采购清单</strong></a> ·
  <a href="#radxa-bom">DIY 头部扩展（自购）</a> ·
  <a href="#printed">分组打印件</a> ·
  <a href="#wiring">舵机串接与焊接图</a> ·
  <a href="#assembly">六步装机检查点</a> ·
  <a href="../dashboard/assembly-tutorial/README.md">三维交互教程</a> ·
  <a href="../radxa/README.md">RK3566 协同大脑</a> ·
  <a href="STL/">STL 目录</a>
</p>

<p>
  <sub><a href="../README.md">← 返回中文首页</a> · <a href="../README.en.md" lang="en">English Home</a></sub>
</p>

</div>

---

本清单适用于 **Duck V1（FLOW AIO45）**。标准复刻使用 39 件机身打印件；其中两只柔性鞋底使用 TPU-85A，其余使用 PLA。标准套件的装配和行走均无需 RK3566。只做标准版时，可跳过第 1.2 节及其扩展接线图。

This BOM covers **Duck V1**. The RK3566 board and all parts in the optional expansion list are outside the standard kit. Purchase and assemble them separately only if you want the extra sensing functions. Both configurations use the same Duck V1 prints. [版本与兼容性 / Hardware generations](../README/hardware-versions.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/bento-kit-dark.zh.webp">
    <img src="../README/assets/bento-kit-light.zh.webp" width="100%" alt="Duck V1 整机散件平铺全景与六大模块组成">
  </picture>
</p>

---

<a id="purchased"></a>

## 1. Duck V1 单台物料 · Parts for one Duck V1

数量栏标明单机用量（或套件备料量）；舵机随盒附带的短线、三路主电源线束和通往头部音频板的杜邦线分开列出，方便散件自购逐项核对。

### 1.1 标准复刻用料 · Standard build

| 部件 · Part | 规格 · Specification | 数量 · Qty | 装机位置与说明 · Notes |
| --- | --- | ---: | --- |
| **主控板** · Controller | `FLOW AIO45` | `1` | `AT32F435`，板载 `ICM-42688-P` 惯导、ELRS 接收机与蓝牙 |
| **总线舵机** · Bus servo | 飞特 `FEETECH HD-1910-C001` | `15` | 双腿 `10` 只（左右各 5），头颈 `5` 只（含鸭嘴 1 只） |
| **舵机短线** · Patch lead | `AMP 2.0` 黑色 `3-pin` | `15` 随件 | 实际串接用 **12 条**（右腿 4、左腿 4、头颈 4），余 3 条备用 |
| **大轴承** · Large bearing | `16 × 22 × 4 mm` | `11` | 双腿髋/膝关节 `8` 颗，头颈叉架与偏航 `3` 颗 |
| **小轴承** · Small bearing | `10 × 15 × 3 mm` | `3` | 左右脚踝各 `1` 颗，头部辅助支撑 `1` 颗 |
| **结构自攻螺丝** · Screw | `PT2×6` | `150+` | 全机 3D 打印结构统一规格（含备用余量） |
| **主控垫高螺母** · Spacer nut | `M2` 尼龙螺母（厚 `2 mm`，对边 `4 mm`） | `4` | 垫在 FLOW AIO45 四个安装孔下方隔开背面焊点 |
| **电源及舵机线束** · Main harness | `XT30` 公头 → 三路 `3-pin` + 单根信号线 | `1` | 电池大电流直供左腿、右腿、颈部三路舵机，单信号线进飞控 |
| **电池盒** · Battery holder | 双节 `18650` 串联，`XT30` 母头 | `1` | 配黑色魔术贴固定绑带 `1` 条，装于机身背部托架 |
| **动力电芯** · Li-ion cells | `18650` 锂离子电芯 | `2` | 选用适配电池盒长度的高倍率动力电芯 |
| **串口音频板** · Audio player | `YX9100-16P` | `1` | 配 `8` 针 `2.54 mm` 直排针 1 条（装机时自行焊上） |
| **扬声器** · Speaker | `2030` 喇叭（带 **2 个独立杜邦母头**引线） | `1` | 装入头部喇叭盒，双母头直插音频板 `SPK` 两脚 |
| **音频连接线** · Audio leads | 母对母杜邦线，约 `25 cm`（红/黑/黄/绿） | `4` | 剪去一端插头焊至 AIO45 背面，母头端插音频板排针 |
| **尼龙扎带** · Cable ties | 黑色小型自锁扎带 | `≥ 2` | 将 4 根音频线理顺固定在颈部**右侧**出线与进线口 |

> **清点与自备工具提示（Inventory & Tools）**
> - **保留从动盘中心螺丝**：舵机盒内附带的小袋 `PT2×4` 螺丝本机不用；但**拆下舵机出厂白色从动盘时拧出的银色中心金属螺丝必须全部留好**，后续锁紧踝轴承内圈压盖、左右腿侧盖及主控转接底板都要复用它。主控板四角出厂套着的红色硅胶减震柱取下不用。
> - **自备操控与装调周边**（不装入机身）：**ELRS 2.4 GHz 遥控器**（CRSF 协议）、**带数据传输功能的 USB 线**（AIO45 主控为 `USB-C`，音频板写音库为其板载 `Micro-USB`）、**18650 充电器**、**电烙铁与焊锡**、小型十字螺丝刀与斜口钳。

<a id="radxa-bom"></a>

### 1.2 Duck V1 用户自购扩展件 · Optional RK3566 Companion Head Upgrade

**以下所有增配部件均需用户另购、自装，标准套件不含。**

若要自行加装 **RK3566 头部感知扩展**（详见 [`radxa/README.md`](../radxa/README.md)），躯干与双腿全部器件、`FLOW AIO45` 固件、`01–39` 号打印件以及头部的 `2030` 喇叭均**完全共用**；仅需取下上表中的 `YX9100-16P` 串口音频板，在头部原位换装以下组件：

| 增配部件 · Upgrade Part | 规格 · Specification | 数量 · Qty | 安装位置与接线说明 · Notes |
| --- | --- | ---: | --- |
| **头部单板电脑** · Companion SBC | 瑞莎 `Radxa ZERO 3W`（`RK3566`，带 40 针排针） | `1` | 竖装于 `02` 号底壳预留卡位；配 `≥ 32 GB` MicroSD 系统卡 `1` 张 |
| **双麦音频扩展板** · Audio HAT | `ReSpeaker 2-Mics Pi HAT V2.0`（`TLV320AIC3104`） | `1` | 直插瑞莎 40 针排针；`2030` 喇叭改插该板 `J2`（`2.0 mm` 2P 喇叭座） |
| **MIPI 摄像头** · CSI Camera | `Radxa Camera 8M 219`（`IMX219`）+ **22→15 针同面排线** | `1` | 用 `4` 颗短 `PT2` 螺丝锁入 `03` 号前盖镜头柱，排线接入瑞莎 CSI 座 |
| **多区测距模块** · ToF Sensor | `VL53L5CX` 模块 + `IR-DF031` 光学保护窗 + Grove `4P` 线 | `1` 套 | 锁入 `03` 号前盖测距窗，接入音频扩展板 `J3` Grove I²C 座（`0x29`） |
| **头部散热风扇** · Cooling Fan | `2507` 轴流风扇（`25 × 25 × 7 mm`，`5 V` 双线） | `1` | **必装**：用 `4` 套 `M2×8` 螺丝 + `M2` 螺母（厚 `1.5 mm`）装于头壳顶窗下，焊至 HAT `4/9` 脚 |

---

<a id="wiring"></a>

## 2. 舵机编号、串接拓扑与主控焊点 · Servo Bus & Soldering Map

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/wiring-map-dark.svg">
    <img src="../README/assets/wiring-map-light.svg" width="100%" alt="15 舵机三支路串接顺序与 FLOW AIO45 正背面焊接速查图">
  </picture>
</p>

- **先逐只单接设 ID，再串接总线**：新舵机出厂 ID 全部相同。请先用主控线束每次**只接一只舵机**，通过[三维教程内嵌工具](../dashboard/assembly-tutorial/README.md)或[网页配置器](../dashboard/README.md)设好 ID（右腿 `10–14`、左腿 `20–24`、头颈 `30–34`），全部设完后再**断开 XT30 电池**用 12 条短线串接。
- **注意头颈支路的物理跳接顺序**：主控线束进颈部下方的 `30` → `31` → **先接下巴嘴舵机 `34`** → 再接连接架内的 `32` → 最后接后方的 `33`。
- **合上头壳前先烧录音库**：音频板装入前盖前（或合盖前），先用数据线将音频板自身 USB 口插到电脑（识别为约 `4 MB` U 盘），在网页配置器「**写入音频板**」页一键写入 95 段出厂音库。

> 固件协议与状态帧中的 15 关节数组固定按 **左腿 `20–24` → 右腿 `10–14` → 头颈 `30–34`** 顺序排列；前 14 个关节由 50 Hz 策略闭环驱动，`34` 号嘴舵机由固件按开关或动作张嘴时长独立驱动。

### Duck V1 可选 DIY 扩展接线（FLOW AIO45 + Radxa ZERO 3W）

自行安装 Duck V1 的 RK3566 扩展时，躯干正面舵机线束保持不变；背面 4 根过颈连接线中的 `T7 / R7` 改为交叉焊至头部 `ReSpeaker HAT` 顶面的 **16 / 18 号针（`UART4_M1`）**，并在网页配置器「**外接设备**」页将 GPS 座切为 `1.5 Mbaud` 外接开发板模式（详细驱动安装见 [`radxa/README.md`](../radxa/README.md)）：

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/radxa-wiring-dark.svg">
    <img src="../README/assets/radxa-wiring-light.svg" width="100%" alt="FLOW AIO45 与 Radxa ZERO 3W + ReSpeaker 双麦扩展板 + IMX219 相机 + VL53L5CX 测距接线图">
  </picture>
</p>

---

<a id="printed"></a>

## 3. 分组打印件清单 · Printed Parts (`01–41`)

整机共 **39 件结构打印件**（`37` 件 `PLA` + `2` 件 `TPU-85A` 柔性鞋底），另加 **2 件 `PLA` 标定工装**。[STL/](STL/) 目录下 `01–41` 每个编号各打印一次：
- **切片设置**：保持 STL 文件原始摆放朝向；文件名标注 `【支撑】` 的 14 个零件在切片器中启用支撑，其余免支撑。
- **装件细节**：`38`、`39` 号 `TPU-85A` 鞋底不分左右，但**边缘较高的一侧须朝向身体内侧**；拧鞋底自攻螺丝快到底时切勿继续大力下压，以免拧穿软质 TPU 夹层。竖向打印的轴承圆孔若有轻微层纹毛刺，用刀尖或螺丝刀轻刮后再平压轴承至端面齐平。

### 头颈组件 · Head & Neck (`01–12`，共 12 件 PLA)

| 编号 | 部件 · Part | 数量 | 材料 | STL 文件 |
| :---: | --- | ---: | :---: | --- |
| `01` | 头壳 · Head shell | 1 | PLA | [`01_头-1件-头壳_1of1_【支撑】.stl`](STL/01_头-1件-头壳_1of1_【支撑】.stl) |
| `02` | 底壳 · Bottom shell | 1 | PLA | [`02_头-1件-底壳_1of1_【支撑】.stl`](STL/02_头-1件-底壳_1of1_【支撑】.stl) |
| `03` | 前盖 · Front cover（预留相机/ToF 位） | 1 | PLA | [`03_头-1件-前盖_1of1.stl`](STL/03_头-1件-前盖_1of1.stl) |
| `04` | 上压盖 · Upper retaining plate | 1 | PLA | [`04_头-1件-上压盖_1of1.stl`](STL/04_头-1件-上压盖_1of1.stl) |
| `05` | 喇叭盒 · Speaker enclosure | 1 | PLA | [`05_头-1件-喇叭盒_1of1.stl`](STL/05_头-1件-喇叭盒_1of1.stl) |
| `06` | 下巴 · Jaw | 1 | PLA | [`06_头-1件-下巴_1of1_【支撑】.stl`](STL/06_头-1件-下巴_1of1_【支撑】.stl) |
| `07` | 上嘴唇 · Upper lip（卡扣免螺丝） | 1 | PLA | [`07_头-1件-上嘴唇_1of1.stl`](STL/07_头-1件-上嘴唇_1of1.stl) |
| `08` | 下嘴唇 · Lower lip | 1 | PLA | [`08_头-1件-下嘴唇_1of1.stl`](STL/08_头-1件-下嘴唇_1of1.stl) |
| `09` | 舵机连接架 · Head servo bracket | 1 | PLA | [`09_头-1件-舵机连接架_1of1_【支撑】.stl`](STL/09_头-1件-舵机连接架_1of1_【支撑】.stl) |
| `10` | 颈部叉架 · Neck fork | 1 | PLA | [`10_头-1件-颈部叉架_1of1_【支撑】.stl`](STL/10_头-1件-颈部叉架_1of1_【支撑】.stl) |
| `11` | 颈部连接片-左 · Left neck link | 1 | PLA | [`11_头-1件-颈部连接片-左_1of1.stl`](STL/11_头-1件-颈部连接片-左_1of1.stl) |
| `12` | 颈部连接片-右 · Right neck link | 1 | PLA | [`12_头-1件-颈部连接片-右_1of1.stl`](STL/12_头-1件-颈部连接片-右_1of1.stl) |

### 躯干组件 · Body (`13–17`，共 5 件 PLA)

| 编号 | 部件 · Part | 数量 | 材料 | STL 文件 |
| :---: | --- | ---: | :---: | --- |
| `13` | 左壳 · Left shell | 1 | PLA | [`13_身-1件-左壳_1of1_【支撑】.stl`](STL/13_身-1件-左壳_1of1_【支撑】.stl) |
| `14` | 右壳 · Right shell | 1 | PLA | [`14_身-1件-右壳_1of1_【支撑】.stl`](STL/14_身-1件-右壳_1of1_【支撑】.stl) |
| `15` | AIO45 转接底板 · AIO45 adapter plate | 1 | PLA | [`15_身-1件-aio45转接底板_1of1.stl`](STL/15_身-1件-aio45转接底板_1of1.stl) |
| `16` | 底板 · Base plate | 1 | PLA | [`16_身-1件-底板_1of1.stl`](STL/16_身-1件-底板_1of1.stl) |
| `17` | 电池背板 · Battery backplate | 1 | PLA | [`17_身-1件-电池背板_1of1.stl`](STL/17_身-1件-电池背板_1of1.stl) |

### 双腿组件 · Legs (`18–39`，共 20 件 PLA + 2 件 TPU-85A)

| 编号 | 部件 · Part | 数量 | 材料 | STL 文件 |
| :---: | --- | ---: | :---: | --- |
| `18–19` | 髋偏航连接座 · Hip yaw mount | 2 | PLA | [`18`](STL/18_腿-2件-髋yaw_1of2_【支撑】.stl) · [`19`](STL/19_腿-2件-髋yaw_2of2_【支撑】.stl) |
| `20–21` | 髋俯仰直角架 · Hip pitch bracket | 2 | PLA | [`20`](STL/20_腿-2件-髋pitch_1of2_【支撑】.stl) · [`21`](STL/21_腿-2件-髋pitch_2of2_【支撑】.stl) |
| `22–23` | 髋安装垫片 · Hip spacer | 2 | PLA | [`22`](STL/22_腿-2件-髋安装垫片_1of2.stl) · [`23`](STL/23_腿-2件-髋安装垫片_2of2.stl) |
| `24–27` | 主动舵盘连接件 · Drive horn | 4 | PLA | [`24`](STL/24_腿-4件-主动舵盘_1of4.stl) · [`25`](STL/25_腿-4件-主动舵盘_2of4.stl) · [`26`](STL/26_腿-4件-主动舵盘_3of4.stl) · [`27`](STL/27_腿-4件-主动舵盘_4of4.stl) |
| `28–29` | 大腿板（左 / 右） · Left / Right thigh | 1 + 1 | PLA | [`28 左`](STL/28_腿-1件-大腿-左_1of1.stl) · [`29 右`](STL/29_腿-1件-大腿-右_1of1.stl) |
| `30–31` | 小腿板（左 / 右） · Left / Right shank | 1 + 1 | PLA | [`30 左`](STL/30_腿-1件-小腿-左_1of1.stl) · [`31 右`](STL/31_腿-1件-小腿-右_1of1.stl) |
| `32–33` | 腿侧盖（左 / 右） · Left / Right leg cover | 1 + 1 | PLA | [`32 左`](STL/32_腿-1件-腿侧盖-左_1of1.stl) · [`33 右`](STL/33_腿-1件-腿侧盖-右_1of1.stl) |
| `34–35` | 轴承 `10×15×3` 内圈压盖 · Bearing cap | 2 | PLA | [`34`](STL/34_腿-2件-轴承10x15x3内圈压盖_1of2.stl) · [`35`](STL/35_腿-2件-轴承10x15x3内圈压盖_2of2.stl) |
| `36–37` | 鞋体（左 / 右） · Left / Right foot | 1 + 1 | PLA | [`36 左`](STL/36_腿-1件-鞋-左_1of1_【支撑】.stl) · [`37 右`](STL/37_腿-1件-鞋-右_1of1_【支撑】.stl) |
| `38–39` | 柔性鞋底 · Flexible sole | 2 | **TPU-85A** | [`38`](STL/38_腿-2件-柔性鞋底-【TPU-85A】_1of2.stl) · [`39`](STL/39_腿-2件-柔性鞋底-【TPU-85A】_2of2.stl) |

### 标定工装 · Calibration Fixtures (`40–41`，共 2 件 PLA)

| 编号 | 部件 · Part | 数量 | 材料 | STL 文件 |
| :---: | --- | ---: | :---: | --- |
| `40` | 站姿支架 · Standing support | 1 | PLA | [`40_支架-1件_1of1.stl`](STL/40_支架-1件_1of1.stl) |
| `41` | 颈部标定夹具 · Neck calibration jig | 1 | PLA | [`41_颈部夹具-1件_1of1.stl`](STL/41_颈部夹具-1件_1of1.stl) |

---

<a id="assembly"></a>

## 4. 六阶段装配检查点 · Assembly Checkpoints

推荐直接打开 **[三维交互装配教程](../dashboard/assembly-tutorial/README.md)** 跟着可旋转模型与语音逐步装机；下表供总览进度与关键核验使用：

| 阶段 · Stage | 阶段完成验收点 · Milestone Checkpoint |
| --- | --- |
| **1 · 清点** `Inventory` | 按采购件与打印件逐项清点，左右对称件分开摆放，准备存放拆下从动盘银色中心螺丝的小盒。 |
| **2 · 下半身** `Lower body` | 从鞋底与踝轴承向上组装小腿、大腿与髋部，双腿汇合到底板后卡入 `40` 号站姿支架（**腿侧盖暂不装**，以免挡住后续插拔线设 ID）。 |
| **3 · 上半身** `Upper body` | 焊好音频板 8 针排针并经 USB 写入出厂音库；装好前盖、喇叭、音频板、上下嘴唇、下巴与颈部叉架（**头顶壳留到最后再扣**）。 |
| **4 · 编号与接线** `IDs & wiring` | 焊好 AIO45 正面电源与 `T2` 信号线；**逐只单接设完 15 个舵机 ID**，断电串好三路短线，再通电核对 15 轴全部在线。 |
| **5 · 合盖与工装** `Close body` | 装回腿侧盖、转接底板与电池背板；焊好背面 4 根音频杜邦线，垫 `M2` 尼龙螺母装上主控与电池，合上机身壳与头壳，在**颈右侧扎好线**并从**左侧推入 `41` 号颈部夹具**。 |
| **6 · 整机标定** `Calibration` | 整机坐稳在站姿支架与颈部夹具上，在[网页配置器](../dashboard/README.md)完成零点采样与 IMU（放平 + 低头）标定，取下两件工装检查 15 轴实时姿态联动。 |

---

<p align="center">
  <sub>适用机型：Duck V1 · <a href="STL/ATTRIBUTION.md">结构件署名与修改声明</a> · <a href="../README.md">中文首页</a> · <a href="../README.en.md">English Home</a></sub>
</p>
