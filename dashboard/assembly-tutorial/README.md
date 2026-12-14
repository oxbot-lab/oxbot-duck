<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../README/assets/oxbot-duck-logo-dark.png">
  <img src="../../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# 三维交互装配教程
**Interactive 3D Assembly Tutorial**

`6 章 48 步三维动画` · `中文语音旁白与字幕` · `网页内嵌舵机设 ID 与整机标定`

<p>
  <a href="https://duck.oxbot.cn/assembly-tutorial/index.html"><strong>打开线上三维教程 ↗</strong></a> ·
  <a href="../../bom/README.md">物料与接线清单</a> ·
  <a href="../README.md">网页配置器</a> ·
  <a href="https://wiki.oxbot.cn/">知识库 Wiki ↗</a>
</p>

<p>
  <sub><a href="../../README.md">← 返回中文首页</a> · <a href="../../README.en.md" lang="en">English Home</a></sub>
</p>

</div>

---

本教程演示 **Duck V1 标准套件（FLOW AIO45）** 的装配和标定。首次连接使用 AIO45，无需购买 RK3566。自购 RK3566 和配件后，另按 [DIY 扩展安装指南](../../radxa/README.md) 操作。

This tutorial covers the Duck V1 standard kit. The optional RK3566 board and its accessories are purchased and assembled separately.

作为[网页配置器](../README.md)的同域多页面子应用（基于 React + Three.js），本教程按装机顺序拆分为 **6 章 48 步**。每一步均配有可自由旋转缩放的三维装机进度模型、语音讲解与同步字幕，并在第 4 章和第 6 章直接将 **Web Serial / Web Bluetooth 舵机编号工具** 与 **三维标定台** 嵌进教程页面，无需在装机中途切换软件。

Six-chapter (48-step) 3D assembly web app bundled directly inside `dashboard/` as a Vite multi-page entry (`assembly-tutorial/index.html`), sharing the configurator’s Web Serial / Web Bluetooth protocol stack, servo ID tool, 3D calibration stage, and same-origin device unlock state.

---

## 1. 六章内容与实操交互 · Chapter Breakdown

| 章节 · Chapter | 步数 | 本章装机内容与网页实操环节 · Highlights & Inline Tools |
| --- | ---: | --- |
| **1 · 安装前准备** `Preparation` | `4` | 拆盒清点 15 只 `HD-1910` 舵机、14 颗大小轴承与 `PT2×6` 螺丝，预览整机完成形态 |
| **2 · 下半身** `Lower body` | `18` | `TPU-85A` 鞋底方向与防拧穿技巧、踝轴承压装、拆从动盘留中心螺丝、小腿/大腿/髋部合拢并卡入站姿支架 |
| **3 · 上半身** `Upper body` | `7` | 音频板 8 针排针焊接、前盖与喇叭安装、头部舵机与上下嘴唇/下巴组装、颈部叉架合体 |
| **4 · 设置舵机 ID 与接线** `IDs & wiring` | `7` | AIO45 三路线束焊接；**页面内嵌编号工具**逐只分配右腿 `10–14`、左腿 `20–24`、头颈 `30–34`，完成后一键检测 15 轴总线连通 |
| **5 · 合盖与完成** `Close covers` | `9` | 装腿侧盖与转接底板，焊接主控背面 4 根音频杜邦线，垫尼龙螺母装入主控与电池，合壳理线并推入颈部标定夹具 |
| **6 · 关节标定** `Calibration` | `3` | **页面内嵌三维标定台**：工装零点采样、IMU 放平 10 秒 + 前倾低头 10 秒采样、拆工装后 15 轴与机身姿态实时联动核验 |

---

## 2. 本地启动与构建部署 · Run, Test & Build

在 `dashboard/` 目录中统一安装依赖、启动开发服务器、运行测试并打包（需要 **Node.js 26** 或满足 `.npmrc` 引擎约束的 `Node.js ^22.22.2 || ^24.15.0 || >=26.0.0`，以及**桌面版 Chrome**）：

```sh
cd dashboard
npm ci
npm run dev
```

- **本地访问地址**：打开 **[http://127.0.0.1:5173/assembly-tutorial/index.html](http://127.0.0.1:5173/assembly-tutorial/index.html)**（也可直接从配置器首页 `http://127.0.0.1:5173/` 的「装配教程」入口点入）。
- **首次访问验证**：首次打开教程需经 USB 或蓝牙连接一次已刷入 Oxbot Duck 固件的真实 FLOW AIO45 主控板（仅核对板信息，此时无需接电池或舵机）；由于与配置器同域（Origin）运行，两边自动共享主控解锁记录。
- **三维与语音素材**由 Oxbot CDN 在线提供。观看模型、中文旁白和提示音需要网络连接。
- **统一测试与生产构建**：在 `dashboard/` 执行 `npm run typecheck && npm run lint && npm test && npm run build`，Vite 会同时将配置器（`dist/index.html`）与本教程（`dist/assembly-tutorial/index.html`）打包进同一份 `dist/` 目录，直接部署到支持 HTTPS 的静态站点即可。
