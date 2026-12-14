"""Oxbot getup task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations

import dataclasses
import math
from copy import deepcopy

import mujoco
import torch
from mjlab.envs.mdp.actions import JointPositionAction, JointPositionActionCfg
from mjlab.envs.mdp.events import push_by_setting_velocity
from mjlab.tasks.registry import register_mjlab_task
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_STANDUP_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks.microduck_standup_env_cfg import STAND_Z as OFFICIAL_STAND_Z
from mjlab_microduck.tasks.microduck_standup_env_cfg import MicroduckStandUpRlCfg, make_microduck_standup_env_cfg

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR
TASK = "Mjlab-StandUp-Flat-OxDuck"
STAND_HIP, STAND_KNEE, STAND_ANKLE = math.radians(28.0), 0.0049, math.radians(28.0) - (0.4579 - 0.4530)   # 写法同啄地、坐站配方
STAND_Z = 0.115      # m，和官方 STAND_Z 相同，所以高度相关的奖励参数都不改
DROP_DZ = 0.10       # m，XGO _XGODUCK_STANDUP_DROP_DZ：站姿以上 10 cm 释放
FREEZE_S = 2.0       # s，XGO _XGODUCK_STANDUP_FREEZE_S：开头锁站姿、不推
EPISODE_S = 8.0      # s，XGO _XGODUCK_STANDUP_EPISODE_S：锁 2 s + 官方 6 s
STEPS_PER_ITER = 24  # 官方起身训练器 num_steps_per_env；课程按控制拍数 × 这个数写
assert math.isclose(OFFICIAL_STAND_Z, STAND_Z), f"官方 STAND_Z 变成 {OFFICIAL_STAND_Z}，高度目标要像 XGO 那样重算"

COLLISION = CollisionCfg(   # 同 XGO a4c78aa 的 XGODUCK_GETUP_COLLISION：所有零件都碰地面，零件之间躯干和头、
    # 头和两只脚、两只脚之间互碰（位 0 地面，位 1 躯干-头，位 2 头和两只脚）。condim / priority / friction 同 fa621fc 的 XGODUCK_COLLISION
    geom_names_expr=(".*_collision",),
    contype={r"^head_collision$": 7, r"^trunk_collision$": 3, r"^(left|right)_foot_collision$": 5, ".*_collision": 1},
    conaffinity={r"^head_collision$": 6, r"^trunk_collision$": 2, r"^(left|right)_foot_collision$": 4, ".*_collision": 0},
    condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
    priority={r"^(left|right)_foot_collision$": 1},
    friction={r"^(left|right)_foot_collision$": (1.0,)},
)


# ── 出生、锁定、推搡（XGO mdp，各版相同）────────────────────────────────────────────────

def set_random_drop_state(env, env_ids, drop_z_min, drop_z_max, euler_abs_max=math.pi):
    """空中掉落出生：关节保持 reset_robot_joints 写的站姿，随机 ZYX 欧拉角（各轴 ±euler_abs_max），根部在 drop_z，静止释放。
    同 XGO mdp.set_random_drop_state。"""
    if env_ids is None or len(env_ids) == 0:
        return
    ids = env_ids.to(env.device, dtype=torch.long)
    n = len(ids)
    roll, pitch, yaw = ((torch.rand(n, device=env.device) * 2 - 1) * euler_abs_max for _ in range(3))
    cr, sr = torch.cos(roll * 0.5), torch.sin(roll * 0.5)
    cp, sp = torch.cos(pitch * 0.5), torch.sin(pitch * 0.5)
    cy, sy = torch.cos(yaw * 0.5), torch.sin(yaw * 0.5)
    quat = torch.stack([cr * cp * cy + sr * sp * sy, sr * cp * cy - cr * sp * sy,     # ZYX 内旋欧拉角 → 四元数（yaw * pitch * roll）
                        cr * sp * cy + sr * cp * sy, cr * cp * sy - sr * sp * cy], dim=1)
    env.sim.data.qpos[ids, 2] = torch.rand(n, device=env.device) * (drop_z_max - drop_z_min) + drop_z_min
    env.sim.data.qpos[ids, 3:7] = quat / torch.linalg.norm(quat, dim=1, keepdim=True).clamp_min(1e-8)
    env.sim.data.qvel[ids, :6] = 0.0


@dataclasses.dataclass(kw_only=True)
class FreezeThenJointPositionActionCfg(JointPositionActionCfg):
    """回合开头 freeze_s 秒内动作强制为 0（= 站姿目标），之后照常。同 XGO mdp 的同名类。"""
    freeze_s: float = FREEZE_S

    def build(self, env):
        return FreezeThenJointPositionAction(self, env)


class FreezeThenJointPositionAction(JointPositionAction):
    cfg: FreezeThenJointPositionActionCfg

    def process_actions(self, actions):
        freeze = (self._env.episode_length_buf.float() * float(self._env.step_dt)) < float(self.cfg.freeze_s)
        if freeze.any():
            actions[freeze] = 0.0
            self._env.action_manager._action[freeze] = 0.0   # "上一拍动作"观测也是 0
        super().process_actions(actions)


def push_by_setting_velocity_after_delay(env, env_ids, delay_s=FREEZE_S, **kwargs):
    """同 mjlab push_by_setting_velocity，锁定期间不推。同 XGO mdp 的同名函数。"""
    if env_ids is None or len(env_ids) == 0:
        return
    env_ids = env_ids.to(env.device)
    t = env.episode_length_buf.float() * float(env.step_dt)
    ready = env_ids[t[env_ids.long()] >= delay_s]
    if len(ready):
        push_by_setting_velocity(env, ready, **kwargs)


# ── 机器人 ────────────────────────────────────────────────────────────────────────

def _get_spec():
    return mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))


def _make_robot():
    """官方起身任务的机器人配置，换身体、碰撞规则、舵机和站姿。用 replace 复制，不改官方那份共用对象。
    舵机同 XGO fa621fc：官方的舵机类型，延迟固定 1 个物理步（4 ms）。"""
    base = MICRODUCK_STANDUP_ROBOT_CFG
    actuators = tuple(
        dataclasses.replace(a, per_joint_motors=(), motor_name=None, model=None, json_path=str(ACTUATOR_JSON), kp_fw=5.0,
                            vin_range=(7.4, 8.0), vin_min=7.0, delay_min_lag=1, delay_max_lag=1)
        for a in base.articulation.actuators)
    joint_pos = dict(base.init_state.joint_pos)
    for side, s in (("left", -1.0), ("right", 1.0)):
        for name, v in (("hip_pitch", s * STAND_HIP), ("knee", s * STAND_KNEE), ("ankle", -s * STAND_ANKLE)):
            key = rf".*{side}_{name}.*"
            assert key in joint_pos, key
            joint_pos[key] = v
    return dataclasses.replace(base, spec_fn=_get_spec, collisions=(COLLISION,),
                               init_state=dataclasses.replace(base.init_state, joint_pos=joint_pos),
                               articulation=dataclasses.replace(base.articulation, actuators=actuators))


# ── 配置 ──────────────────────────────────────────────────────────────────────────

def _set_xgo_task_file_rewards(cfg):
    """XGO 起身任务文件（microduck_standup_env_cfg.py）相对官方改的两处，XGO 各版都有。"""
    cfg.rewards["head_pose_tracking"].weight = 1.25   # 官方 0.75
    stages = cfg.curriculum["head_pose_bias_weight"].params["weight_stages"]
    assert [s["step"] for s in stages] == [0, 3000 * STEPS_PER_ITER, 4000 * STEPS_PER_ITER], stages   # 官方变了就重核
    cfg.curriculum["head_pose_bias_weight"].params["weight_stages"] = [
        {"step": 0, "weight": 0.0},
        {"step": 1000 * STEPS_PER_ITER, "weight": 0.5},
        {"step": 2000 * STEPS_PER_ITER, "weight": 1.5},
        {"step": 3000 * STEPS_PER_ITER, "weight": 2.0},
        {"step": 4000 * STEPS_PER_ITER, "weight": 3.0},
    ]


def _set_drop_spawn(cfg):
    """同 XGO 的 _retarget_xgoduck_standup 里出生、锁定、推搡、回合、接触上限和求解器那部分；高度目标不动（见文件开头）。"""
    drop_z = STAND_Z + DROP_DZ
    ev = cfg.events["set_ground_state"]
    ev.func = set_random_drop_state
    ev.params = {"drop_z_min": drop_z - 0.005, "drop_z_max": drop_z + 0.005, "euler_abs_max": math.pi}
    cfg.curriculum.pop("ground_state_mix", None)
    cfg.episode_length_s = EPISODE_S
    joint = cfg.actions["joint_pos"]
    cfg.actions["joint_pos"] = FreezeThenJointPositionActionCfg(
        **{f.name: getattr(joint, f.name) for f in dataclasses.fields(joint)}, freeze_s=FREEZE_S)
    if "push_robot" in cfg.events:
        cfg.events["push_robot"].func = push_by_setting_velocity_after_delay
        cfg.events["push_robot"].params["delay_s"] = FREEZE_S
    cfg.sim.nconmax = 200
    cfg.sim.mujoco.iterations, cfg.sim.mujoco.ls_iterations = 30, 50


def _set_physics_and_randomization(cfg):
    """同 XGO fa621fc 的 configure_xgoduck_physics（4 ms × 5，关躯干质量随机）；再把头部重心随机列表里的 bearing_roll 去掉。"""
    cfg.sim.mujoco.timestep, cfg.decimation = 0.004, 5
    cfg.events.pop("randomize_mass_inertia", None)
    head = cfg.events["randomize_head_com"].params
    head["asset_cfg"] = dataclasses.replace(
        head["asset_cfg"], body_names=tuple(b for b in head["asset_cfg"].body_names if b != "bearing_roll"))


def make_oxduck_getup_env_cfg(play: bool = False):
    cfg = deepcopy(make_microduck_standup_env_cfg(play=play))   # 官方的任务函数之间共用嵌套的默认对象，先复制再改（同 XGO、啄地配方）
    cfg.scene.entities = {"robot": _make_robot()}
    _set_xgo_task_file_rewards(cfg)
    _set_drop_spawn(cfg)
    _set_physics_and_randomization(cfg)
    return cfg


OxduckGetupRlCfg = dataclasses.replace(
    MicroduckStandUpRlCfg, logger="tensorboard", experiment_name="oxduck_standup", run_name="oxduck",
    upload_model=False)   # 总轮数 15000 同官方和 XGO；每 250 轮存一张

register_mjlab_task(
    task_id=TASK,
    env_cfg=make_oxduck_getup_env_cfg(),
    play_env_cfg=make_oxduck_getup_env_cfg(play=True),
    rl_cfg=OxduckGetupRlCfg,
    runner_cls=MicroduckOnPolicyRunner,
)
