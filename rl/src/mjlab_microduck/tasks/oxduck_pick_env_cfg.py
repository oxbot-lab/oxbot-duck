"""Oxbot pick task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations
from copy import deepcopy

import dataclasses
import math

import mujoco
import numpy as np
import torch
from mjlab.managers import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.tasks.registry import register_mjlab_task
from mjlab.utils.noise import UniformNoiseCfg as Unoise
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_GROUND_PICK_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks import mdp as microduck_mdp
from mjlab_microduck.tasks.microduck_ground_pick_env_cfg import (
    DESCENT_END,
    HOLD_END,
    RISE_END,
    MicroduckGroundPickRlCfg,
    make_microduck_ground_pick_env_cfg,
)

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR
TASK = "Mjlab-GroundPick-Flat-OxDuck"
STAND_Z = 0.115           # m，V1 站定实测 114～117 mm，和官方相同
MOUTH_TIP_SHIFT = 0.015   # m，沿嘴方向往前移：模型头碰撞块超出 mouth_tip 23 mm，移后 8 mm，同 XGO
# 站姿（出生姿势，也是动作和观测的零点、回站奖励和姿势引导的起点）。定法同官方 HOME_FRAME：重心正好在踝轴上方
# （官方鸭子 26.24° 时 +0.5 mm，XGO 22° 时 -0.5 mm）。新模型 oxbot_v2_meas_v1 上正好在上方是 25.96°（28° 时 -2.2 mm）。
# The 28-degree hip pose leaves margin around the measured balance transition.
# 上一版 meas_v2 上也是 28°（26.24° 时 +1.6 mm，28° 时 -0.3 mm）。膝 0.28°、踝比髋小 0.28° 同官方，躯干水平。
# 固件 POSE=oxduck 的 default_deg 要跟着用同一组（一份固件只有一组站姿），否则观测和动作对不上。
STAND_HIP, STAND_KNEE, STAND_ANKLE = math.radians(28.0), 0.0049, math.radians(28.0) - (0.4579 - 0.4530)

COLLISION = CollisionCfg(   # 同 XGO 的 XGODUCK_COLLISION：所有零件都碰地面，零件之间只有躯干和头互碰
    geom_names_expr=(".*_collision",),
    contype={r"^(trunk_collision|head_collision)$": 3, ".*_collision": 1},
    conaffinity={r"^(trunk_collision|head_collision)$": 2, ".*_collision": 0},
    condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
    priority={r"^(left|right)_foot_collision$": 1},
    friction={r"^(left|right)_foot_collision$": (1.0,)},
)
PHASE = dict(descent_end=DESCENT_END, hold_end=HOLD_END, rise_end=RISE_END)

# 姿势引导的目标：XGO 的 pick_conf（xgoduck_rl view.py，髋 80、膝 0、踝 50、颈 -120、头 -90）。左腿是 -髋 +膝 +踝，右腿相反。
PICK_HIP, PICK_KNEE, PICK_ANKLE = math.radians(80), 0.0, math.radians(50)
PICK_NECK, PICK_HEAD = math.radians(-120), math.radians(-90)
PICK_POSE = {
    "left_hip_yaw": 0.0, "left_hip_roll": math.radians(-5), "left_hip_pitch": -PICK_HIP, "left_knee": PICK_KNEE, "left_ankle": PICK_ANKLE,
    "neck_pitch": PICK_NECK, "head_pitch": PICK_HEAD, "head_yaw": 0.0, "head_roll": 0.0,
    "right_hip_yaw": 0.0, "right_hip_roll": math.radians(5), "right_hip_pitch": PICK_HIP, "right_knee": -PICK_KNEE, "right_ankle": -PICK_ANKLE,
}


def ground_pick_gravity_x_phased(env, command_name="twist", max_forward=0.65, descent_end=DESCENT_END, hold_end=HOLD_END, rise_end=RISE_END,
                                 asset_cfg=SceneEntityCfg("robot", body_names=("trunk_base",))):
    """低头和贴地时奖励前倾（xgoduck_rl fa621fc，Apache-2.0，官方没有）：值就是躯干系重力 x，超过 max_forward 归零。"""
    gx = env.scene[asset_cfg.name].data.projected_gravity_b[:, 0]
    raw = torch.where(gx > max_forward, torch.zeros_like(gx), gx)
    return microduck_mdp.phase_pose_blend(microduck_mdp._gp_phase(env, command_name), descent_end, hold_end, rise_end) * raw


def ground_pick_gravity_y_abs_phased(env, command_name="twist", descent_end=DESCENT_END, hold_end=HOLD_END, rise_end=RISE_END,
                                     asset_cfg=SceneEntityCfg("robot", body_names=("trunk_base",))):
    """低头和贴地时的侧倾 |重力 y|，配负权重（xgoduck_rl fa621fc，Apache-2.0，官方没有）。"""
    gy = env.scene[asset_cfg.name].data.projected_gravity_b[:, 1]
    return microduck_mdp.phase_pose_blend(microduck_mdp._gp_phase(env, command_name), descent_end, hold_end, rise_end) * gy.abs()


def _get_spec():
    """机身模型原样加载，只把 mouth_tip 沿它自己的 x 轴（嘴的方向）往前移。"""
    spec = mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))
    site = spec.site("mouth_tip")
    forward = np.zeros(3)
    mujoco.mju_rotVecQuat(forward, np.array([MOUTH_TIP_SHIFT, 0.0, 0.0]), np.array(site.quat, dtype=float))
    site.pos = np.array(site.pos, dtype=float) + forward
    return spec


def _make_robot():
    """官方啄地任务的机器人配置，换机身模型、碰撞规则和舵机。用 replace 复制，不改官方那份共用对象。"""
    base = MICRODUCK_GROUND_PICK_ROBOT_CFG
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


def _set_physics_and_randomization(cfg):
    """同 XGO 的 configure_xgoduck_physics（4 ms × 5，关躯干质量随机）；再把头部重心随机列表里的 bearing_roll 去掉。"""
    cfg.sim.mujoco.timestep, cfg.decimation = 0.004, 5
    cfg.events.pop("randomize_mass_inertia", None)
    head = cfg.events["randomize_head_com"].params
    head["asset_cfg"] = dataclasses.replace(
        head["asset_cfg"], body_names=tuple(b for b in head["asset_cfg"].body_names if b != "bearing_roll"))


def _set_xgo_rewards(cfg):
    """同 XGO 的 _xgoduck_ground_pick_cfg，只换姿势目标。std 0.04 在站姿时几乎没有梯度，要靠前倾和姿势引导带下去，所以这几项一起用。"""
    r = cfg.rewards
    r["hip_yaw_roll_hold"] = RewardTermCfg(
        func=microduck_mdp.joint_deviation_l1, weight=-7.0,
        params={"asset_cfg": SceneEntityCfg("robot", joint_names=(r".*hip_yaw.*", r".*hip_roll.*"))})
    r["descent_gravity_x"] = RewardTermCfg(func=ground_pick_gravity_x_phased, weight=1.0,
                                           params={"command_name": "twist", "max_forward": 0.65, **PHASE})
    r["descent_gravity_y_abs"] = RewardTermCfg(func=ground_pick_gravity_y_abs_phased, weight=-1.0,
                                               params={"command_name": "twist", **PHASE})
    r["mouth_ground_proximity"].params["std"] = 0.04
    r["neck_vel_descent"].weight = -0.01
    r["descent_pick_pose"] = RewardTermCfg(func=microduck_mdp.phase_pose_track, weight=1.0,
                                           params={"command_name": "twist", "std": 0.4, "target_pose": PICK_POSE, **PHASE})


def _set_imu_noise(cfg):
    """同 XGO 的啄地任务文件（官方是 ±0.03 rad/s、±0.01）。"""
    actor = cfg.observations["actor"].terms
    w, g = math.radians(5.0), math.sin(math.radians(2.0))
    actor["base_ang_vel"].noise = Unoise(n_min=-w, n_max=w)
    actor["projected_gravity"].noise = Unoise(n_min=-g, n_max=g)


def make_oxduck_pick_env_cfg(play: bool = False):
    cfg = deepcopy(make_microduck_ground_pick_env_cfg(play=play))
    cfg.scene.entities = {"robot": _make_robot()}
    _set_physics_and_randomization(cfg)
    cfg.events["reset_base"].params["pose_range"]["z"] = (STAND_Z - 0.005, STAND_Z + 0.005)
    _set_imu_noise(cfg)
    _set_xgo_rewards(cfg)
    return cfg


OxduckPickRlCfg = dataclasses.replace(
    MicroduckGroundPickRlCfg, logger="tensorboard", experiment_name="oxduck_ground_pick", run_name="oxduck",
    upload_model=False)   # 总轮数 20000 同官方和 XGO；每 250 轮存一张

register_mjlab_task(
    task_id=TASK,
    env_cfg=make_oxduck_pick_env_cfg(),
    play_env_cfg=make_oxduck_pick_env_cfg(play=True),
    rl_cfg=OxduckPickRlCfg,
    runner_cls=MicroduckOnPolicyRunner,
)
