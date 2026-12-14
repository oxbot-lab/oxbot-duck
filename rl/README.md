<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../README/assets/oxbot-duck-logo-dark.png">
  <img src="../README/assets/oxbot-duck-logo-light.png" height="30" alt="Oxbot Duck">
</picture>

# Oxbot Duck 强化学习工程
**Reinforcement Learning & Sim-to-MCU Pipeline**

`Python 3.12 + uv` · `mjlab + rsl_rl (PPO)` · `14 个 Oxbot 任务` · `61 维观测 → 14 轴输出 (50 Hz)`

<p>
  <a href="#train"><strong>环境与快速训练</strong></a> ·
  <a href="#deploy">回放、导出与上板</a> ·
  <a href="#tasks">14 个任务速查表</a> ·
  <a href="../README/rl-upstream.md">相对上游改动</a>
</p>

<p>
  <sub><a href="../README.md">← 返回中文首页</a> · <a href="../README.en.md" lang="en">English Home</a> · <a href="../firmware/README.md">板载推理固件</a></sub>
</p>

</div>

---

当前产品目标为 **Duck V1（FLOW AIO45）**，训练与板上步态均无需 RK3566。模型目录 `oxbot_v2` 是现款 Duck V1 的仿真配置，`oxbot_v1` 是历史踢球配置；这些标识按现有训练和检查点接口保留。未来产品 Duck V2 将单独适配。[硬件代际与兼容范围](../README/hardware-versions.md)


本模块基于 Pollen Robotics 的 `Microduck RL`（`mjlab` + `rsl_rl`）构建，在同一套任务注册表中同时提供原版 `MicroDuck`（XL330）任务与 **14 个 Oxbot Duck 任务**。选择以 `-OxDuck` 或 `-OxbotDuck` 结尾的任务 ID，即可针对本机约 `830 g` 实测连杆惯量、39 件打印外观、鞋底碰撞凸包以及飞特 `HD-1910`（BAM M6）执行器参数训练动作策略。

Built on `mjlab` and `rsl_rl`, this package registers **14 Oxbot task IDs** (`-OxDuck` / `-OxbotDuck`) tailored to the `FEETECH HD-1910` actuators and measured Duck V1 link inertias, alongside all upstream `-MicroDuck` tasks.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../README/assets/rl-pipeline-dark.svg">
    <img src="../README/assets/rl-pipeline-light.svg" width="100%" alt="PPO 仿真训练 → 烘焙归一化导出 → 逐拍数值对齐 → 量化写入动作槽">
  </picture>
</p>

---

<a id="train"></a>

## 1. 环境安装与快速训练 · Setup & Training

需要 **Python 3.12**（受执行器建模库约束固定为 `>=3.12, <3.13`）和 **uv**。从仓库根目录进入 `rl/`，同步锁定依赖后可先在 CPU 上跑通 5 轮冒烟训练，验证场景构建与检查点保存链路：

```sh
cd rl
uv sync --locked
uv run list-envs

# CPU 快速冒烟测试（64 并行环境，5 轮迭代）
uv run train Mjlab-Velocity-Flat-OxDuck --gpu-ids None --env.scene.num-envs 64 --agent.max-iterations 5
```

在配备 NVIDIA GPU（CUDA）的机器上开展正式训练（`aarch64` Linux 主机也会按 `pyproject.toml` 自动路由至 CUDA 版 PyTorch）：

```sh
uv run train Mjlab-Velocity-Flat-OxDuck --gpu-ids 0 --env.scene.num-envs 4096
```

- **断点续训与跨任务热启动**：传入 `--init-checkpoint <本地 .pt | hf://...>` 可从本地或 Hub 训练包恢复进度；搭配环境变量 `MICRODUCK_WARM_START=1` 可在新任务中复用权重并重置课程进度。详见 **[训练检查点包说明](docs/training_checkpoints.md)**。
- **云端托管 GPU 训练**：在任意 `uv run train ...` 命令末尾加上 `--hf-jobs`，即可把当前工作树打包提交到 Hugging Face Jobs 托管显卡并每 60 秒自动回传检查点。详见 **[HF Jobs 说明](scripts/hf/README.md)**。

---

<a id="deploy"></a>

## 2. 仿真回放、导出 ONNX 与上板部署 · Replay, Export & MCU Deploy

将下方 `CHECKPOINT` 设为训练输出目录 `logs/rsl_rl/<实验名>/<运行名>/model_<轮数>.pt` 中的实际文件：

```sh
TASK=Mjlab-Velocity-Flat-OxDuck
CHECKPOINT='logs/rsl_rl/oxduck_velocity/<run>/model_4.pt'

# 1) 打开交互三维窗口观察策略表现
uv run play "$TASK" --checkpoint-file "$CHECKPOINT" --num-envs 1

# 2) 将观测均值与标准差烘焙进 ONNX 计算图
uv run scripts/export.py "$TASK" --checkpoint-file "$CHECKPOINT" --onnx-file walk.onnx --num-envs 1 --device cpu

# 3) 在同一机型与 HD-1910 控制器上，逐拍比对 100 步内 ONNX 与 PyTorch 的 61 维观测和 14 维输出
uv run scripts/check_oxbot_onnx.py "$TASK" walk.onnx --steps 100 --checkpoint "$CHECKPOINT"
```

手头还没有训练检查点时，可直接回放固件目录随附的默认步态权重：

```sh
uv run scripts/check_oxbot_onnx.py Mjlab-Velocity-Flat-OxDuck ../firmware/policies/walk_ox1120_8000.onnx --steps 100
```

### FLOW AIO45 板载网络契约与两条上板路径

板载推理器仅接受固定拓扑的静态计算图（拒绝猜测未知算子）：
- **算子序列**：`Sub`（减均值）→ `Div`（除以标准差）→ `Gemm` → `Elu` → `Gemm` → `Elu` → `Gemm` → `Elu` → `Gemm`（`Gemm` 要求 `transB=1`，`Elu` 要求 `alpha=1.0`）；
- **维度与容量**：输入 **61 维**、输出 **14 维**（第 15 轴嘴舵机由固件独立控制），单隐层宽度 `≤ 512`，打包后的板用文件 `≤ 448 KB`。

导出 `.onnx` 后任选一种方式装入机器鸭片外 Flash（`0` 号槽为步态，`1–14` 号槽为动作）：
1. **浏览器一键刷入（推荐）**：打开 **[网页配置器](../dashboard/README.md)** 的「**模型 → 自己训练的动作**」，选择 `.onnx` 并套用动作模板，浏览器本地完成校验、`int8-g32` 量化、自检向量生成与槽位烧录。
2. **命令行打包上传**：使用 [`../firmware/tools/export_model.py --image`](../firmware/README.md#models) 转换出 `.bin` 镜像，再运行 `onboard.py model upload` 写入主控。

---

<a id="tasks"></a>

## 3. 14 个 Oxbot 注册任务全表 · Registered Oxbot Tasks

| 任务 ID · Task ID | 配方源码 · Recipe | 机型与任务描述 · Profile & Goal | 板载模板与随附权重 · Board Asset |
| --- | --- | --- | --- |
| `Mjlab-Velocity-Flat-OxDuck` | [`oxduck_walk_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_walk_env_cfg.py) | **Duck V1** 全向行走、停步与原地转向（`0` 号槽主步态） | `walk` · [`walk_ox1120_8000.onnx`](../firmware/policies/walk_ox1120_8000.onnx) |
| `Mjlab-StandUp-Flat-OxDuck` | [`oxduck_getup_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_getup_env_cfg.py) | **Duck V1** 跌倒后从仰卧/侧躺恢复站立 | `getup` · [`getup_ox1123_5750.onnx`](../firmware/policies/getup_ox1123_5750.onnx) |
| `Mjlab-SitStand-Flat-OxDuck` | [`oxduck_sitstand_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_sitstand_env_cfg.py) | **Duck V1** 按住开关平稳坐下、松开开关回站姿 | `sit` · [`sit_ox1119_4999.onnx`](../firmware/policies/sit_ox1119_4999.onnx) |
| `Mjlab-GroundPick-Flat-OxDuck` | [`oxduck_pick_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_pick_env_cfg.py) | **Duck V1** 蹲身伸颈使嘴尖触地并收回（4.0s 周期，板上 3.6s 交回） | `pick` · [`pick_ox1120_7500.onnx`](../firmware/policies/pick_ox1120_7500.onnx) |
| `Mjlab-Roulade-Flat-OxDuck` | [`oxduck_roulade_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_roulade_env_cfg.py) | **Duck V1** 低头向前滚翻一周并双脚落地回正 | `roll` · [`roll_ox1119_8000.onnx`](../firmware/policies/roll_ox1119_8000.onnx) |
| `Mjlab-Expressive-Excited-OxDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 兴奋表情动作（`3.0 s` / 150 拍相位轨迹） | `expressive` · [`excited_ox1120_2250.onnx`](../firmware/policies/excited_ox1120_2250.onnx) |
| `Mjlab-Expressive-Shy-OxDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 害羞表情动作（`3.5 s` / 175 拍相位轨迹） | `shy` · [`shy_ox1120_2750.onnx`](../firmware/policies/shy_ox1120_2750.onnx) |
| `Mjlab-Expressive-Giggle-OxDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 咯咯笑表情动作（`2.5 s` / 125 拍相位轨迹） | `expressive` (125 拍) · 配置器内置 `giggle` |
| `Mjlab-Expressive-Sassy-OxDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 扭屁股表情动作（`3.5 s` / 175 拍相位轨迹） | `shy` (175 拍) · 配置器内置 `sassy` |
| `Mjlab-Expressive-Proud-OxbotDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 神气表情动作（`3.0 s` 相位，注意后缀 `-OxbotDuck`） | `expressive` (150 拍) · 配置器内置 `proud` |
| `Mjlab-Expressive-Hmph-OxbotDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 哼气表情动作（`3.5 s` 相位，后缀 `-OxbotDuck`） | `shy` (175 拍) · 配置器内置 `hmph` |
| `Mjlab-Expressive-Tremendous-70-OxbotDuck` | [`oxbot_expressions/`](src/mjlab_microduck/tasks/oxbot_expressions/__init__.py) | **Duck V1** 长轨迹舞步（`18.26 s` / 913 拍，倾角阈值 40°，后缀 `-OxbotDuck`） | `expressive` (913 拍) · 配置器内置 `tremendous70` |
| `Mjlab-BallKick-Left-Flat-OxDuck` | [`oxduck_ballkick_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_ballkick_env_cfg.py) | **历史仿真模型** 左脚踢球配方 | 实验任务（`oxbot_v1` 模型） |
| `Mjlab-BallKick-Right-Flat-OxDuck` | [`oxduck_ballkick_env_cfg.py`](src/mjlab_microduck/tasks/oxduck_ballkick_env_cfg.py) | **历史仿真模型** 右脚踢球配方 | 实验任务（`oxbot_v1` 模型） |

> **碰撞几何提示**：Duck V1 的公开仿真模型可视外观来自 [BOM 39 个打印件](../bom/README.md)，双脚碰撞凸包由鞋体与 `TPU-85A` 鞋底重建，其余机身部位默认使用包围盒代理。训练全身滚触任务且持有完整 CAD 导出 MJCF 时，可按 [训练差异说明](../README/rl-upstream.md#2-机身惯量与接触几何) 设置 `OXBOT_V2_MODEL_DIR` 切换。

---

## 4. 回归测试与版权来源 · Tests & Licenses

```sh
uv run --locked --with pytest pytest tests/
```

软件代码、执行器配置与 3D 网格的授权范围分别见 **[LICENSE](LICENSE)**、**[NOTICE](NOTICE)** 与 **[LICENSE-MODELS.md](LICENSE-MODELS.md)**；上游原机用法亦可参考 [Microduck RL 基线文档](https://github.com/pollen-robotics/microduck_rl/blob/e3b30dda70177647781a87e5b37ee48e658cc756/README.md)。
