<div align="center">

# 训练工程与 Microduck RL 的差异
**Training Codebase Comparison: Oxbot Duck RL vs. Upstream Microduck RL**

<p>
  <a href="../rl/README.md"><strong>RL 训练快速上手</strong></a> ·
  <a href="../rl/README.md#tasks">14 个 Oxbot 任务全表</a> ·
  <a href="firmware-upstream.md">固件架构对照</a> ·
  <a href="../README.md">← 返回中文首页</a> ·
  <a href="../README.en.md" lang="en">English Home</a>
</p>

</div>

---

[`rl/`](../rl/README.md) 模块以 Pollen Robotics `microduck_rl` 的 `develop` 提交 [`e3b30dd`](https://github.com/pollen-robotics/microduck_rl/tree/e3b30dda70177647781a87e5b37ee48e658cc756) 为基线，在同一个 `mjlab` 插件注册表中保留原版 Microduck 全部任务，并新增 **14 个面向本机硬件的 Oxbot 任务**。其中表情与长舞步参考了上游 `expressive-motions` 分支 [`4dd6989`](https://github.com/pollen-robotics/microduck_rl/tree/4dd6989ac3d156b9c002c3ac5d98c3c7dbb8f143)，并针对本机实测连杆惯量、步态奖励、物理随机化及飞特 `HD-1910` 执行器参数完成硬件适配。

> **上游演进与基线锁定说明（`e3b30dd` vs. `29fe1f1a`）**：上游 `microduck_rl` 在 `e3b30dd` 之后的 `develop` 提交（至 [`29fe1f1a`](https://github.com/pollen-robotics/microduck_rl/tree/29fe1f1a)）针对量产 DVT 机型重导出了 CAD MJCF，并将鸭嘴并入策略网络（`model_api 3`：**65 维观测 → 15 维动作**）。Duck V1 的 FLOW AIO45 裸机推理器、网页在线量化器、随附 7 份 ONNX 及 12 款板用镜像均建立在 **`61 维观测 → 14 维关节目标`** 契约之上（第 15 轴鸭嘴 ID `34` 由固件独立驱动），因此本仓固定对齐 `e3b30dd` 接口基线。

---

## 1. 代码目录映射（相对于 `rl/`）

熟悉上游 `microduck_rl` 的开发者可沿用完全一致的 CLI 命令、任务工厂与检查点工具：

| 工程路径 | Oxbot Duck 的适配与扩展 |
| --- | --- |
| [`pyproject.toml`](../rl/pyproject.toml) · `uv.lock` | 保留 `mjlab-microduck` 包名、Python 3.12 锁定依赖、`mjlab.tasks` 插件入口及 `aarch64` Linux CUDA PyTorch 索引绑定。 |
| [`src/mjlab_microduck/robot/`](../rl/src/mjlab_microduck/robot/) | 保留上游 `microduck` 与 `xl330_test_bench`；新增 **`oxbot_v2`**、供历史踢球任务使用的 `oxbot_v1`，以及外部完整 MJCF 路径覆盖与头颈限位配置。 |
| [`src/mjlab_microduck/actuator/`](../rl/src/mjlab_microduck/actuator/) | 新增飞特 `HD-1910` 的 BAM M6 参数（`hd1910_m6.json`）。Oxbot 在全部 14 个策略关节统一采用该执行器，关闭上游 XL330 混合舵机分配并初始化内部目标缓冲。 |
| [`src/mjlab_microduck/tasks/`](../rl/src/mjlab_microduck/tasks/) | 上游 `*-MicroDuck` 任务保持不变；新注册 **[14 个 Oxbot 任务 ID](../rl/README.md#tasks)**（5 个 Duck V1 步态与全身技能、7 个 Duck V1 表情与舞步、2 个历史仿真模型的左右脚踢球）。 |
| [`scripts/`](../rl/scripts/) | 复用 `export.py` 导出烘焙观测归一化的 ONNX；新增 `check_oxbot_onnx.py`，用所选 Oxbot 配方构建回放环境并与 `.pt` 检查点做逐拍数值对齐校验。 |
| [`tests/`](../rl/tests/) · [`docs/`](../rl/docs/) | 保留全部上游测试与 [Hub 训练包文档](../rl/docs/training_checkpoints.md)；新增 Oxbot 执行器型号、50 Hz 控制频率、`61 → 14` 维度及足底离地高度回归测试。 |
| 云端训练与打包 | `--hf-jobs` 以 `rl/` 为打包根目录（详见 [HF Jobs 说明](../rl/scripts/hf/README.md)）；上游 `publish` 面向 Linux `robotd`，而 AIO45 板用镜像由 `firmware/` 或网页配置器量化生成。 |

---

## 2. 机身惯量与接触几何

- **实测连杆惯量与 39 件打印外观**：`oxbot_v2` 采用本机 MJCF 的关节树、轴向、IMU 位姿和足底锚点，并使用按实机称重校正后的连杆惯量（整机模型质量约 **`830 g`**）。可视几何直接由 [BOM 中的打印 STL](../bom/STL/) 简化配准生成（31 种网格对应 39 个安装实例），15 只舵机显示为简化盒体，嘴舵机固连于头部 `jaw_soft` 刚体；可视网格不附加惯量或碰撞。[Duck V1 当前仿真模型](../rl/src/mjlab_microduck/robot/oxbot_v2/)
- **足底凸包与全身包围盒代理**：碰撞几何与外观分离。双脚碰撞凸包由公开的鞋体（`36`、`37`）和 `TPU-85A` 柔性鞋底（`38`、`39`）重建——在配方站姿下，重建足底最低点离地约 `1.010 mm`（原 CAD 凸包约 `1.001 mm`）。公开仓其余 13 个机身接触部位（及 历史踢球模型）使用包围盒代理，因此起身、前滚翻等全身滚触地面任务的受力会与完整 CAD 凸包存在细微差异；实机部署新动作前请配合软垫做上机验证。

若本地持有完整 CAD 导出的 MJCF 目录（含 `robot.xml` 及相对网格资源），可通过环境变量一键切换（仅影响对应 Oxbot 机型，上游 `MicroDuck` 任务不受影响）：

```sh
export OXBOT_V2_MODEL_DIR=/path/to/oxbot_v2_meas_v1_hull15
export OXBOT_V1_MODEL_DIR=/path/to/oxbot_v1_meas_v2_hull15
uv run train Mjlab-Velocity-Flat-OxDuck --gpu-ids 0
```

---

## 3. 配方特征与实机接口

- **全向步态（[`oxduck_walk_env_cfg.py`](../rl/src/mjlab_microduck/tasks/oxduck_walk_env_cfg.py)）**：采用 `28°` 髋俯仰站姿、`0.116608 m` 躯干出生高度，按实机标定窗口限制头颈采样；`HD-1910` 设 `KP = 5`，训练电压随机区间 `7.4–8.0 V`，控制延迟随机 `1–6` 个物理步。
- **全身技能与表情（[`tasks/`](../rl/src/mjlab_microduck/tasks/)）**：起身覆盖多姿态跌落恢复；坐站跟踪开关保持指令与站高目标；啄地跟踪嘴尖触地点位；前滚翻按碰撞外形校正起始离地间隙。七种表情与舞步共享相位参考轨迹奖励，并保留与既有检查点兼容的任务名（`Proud`、`Hmph`、`Tremendous-70` 后缀为 `-OxbotDuck`，其余为 `-OxDuck`）。
- **50 Hz 片上部署契约**：策略以 **50 Hz** 输入 **61 维观测**、输出 **14 个关节目标**（第 15 轴鸭嘴由固件单独控制）。`rsl_rl` 检查点（`.pt`）经 `scripts/export.py` 导出为带归一化的四层 `Gemm/ELU` ONNX 后，直接交由网页配置器或 `firmware/tools/export_model.py` 生成 FLOW AIO45 片外 Flash 模型镜像。

---

<details>
<summary><strong>English Summary</strong></summary>

<br>

The `rl/` module preserves the upstream `mjlab-microduck` package layout, CLI commands, regression tests, and original `MicroDuck` tasks while adding **[14 Oxbot task IDs](../rl/README.md#tasks)**. Walking, fall recovery, sit/stand, ground pick, forward roll, and seven expressive/dance motions target **Duck V1** (`FEETECH HD-1910` BAM M6 parameters, ~`830 g` measured link inertias, 39 BOM visual meshes, and rebuilt shoe/sole collision hulls, with box collision proxies on remaining body links). The two ball-kick recipes retain the legacy oxbot_v1 simulation profile.

Point `OXBOT_V2_MODEL_DIR` or `OXBOT_V1_MODEL_DIR` to a full CAD MJCF export when reproducing full-body hull contacts. Policies run at 50 Hz (`61` observations → `14` joint targets, with the 15th beak servo driven independently by MCU firmware) and quantize directly into FLOW AIO45 external-flash slots via Chrome or `firmware/tools/export_model.py`—which is why this package intentionally pins upstream baseline `e3b30dd` rather than later upstream `develop` commits (`29fe1f1a`) that migrated DVT Linux policies to a `65 → 15` mouth-in-policy contract.

</details>

---

## 4. 来源与授权范围

上游 Pollen Robotics 的 Python 代码与官方 3D 网格保留各自许可；Duck V1 可视网格与足底碰撞凸包衍生自本仓 BOM 打印件（CC BY-NC-SA 4.0）；随附的自训策略权重也采用 CC BY-NC-SA 4.0。
→ [项目分项许可](../README.md#致谢与许可证) · [RL 软件许可](../rl/LICENSE) · [3D 模型许可及覆盖路径](../rl/LICENSE-MODELS.md)
