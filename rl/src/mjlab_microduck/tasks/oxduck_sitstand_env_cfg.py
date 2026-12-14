"""Oxbot sitstand task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations

import dataclasses
import hashlib
import math
import re
from copy import deepcopy
from pathlib import Path

import mujoco
from mjlab.envs.mdp import dr
from mjlab.managers import EventTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.tasks.registry import register_mjlab_task
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.actuator import BacklashEncoderBamActuatorCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_STANDUP_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks.backlash import make_backlash_variant
from mjlab_microduck.tasks.microduck_sitstand_env_cfg import MicroduckSitStandRlCfg, make_microduck_sitstand_env_cfg

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR
TASK = "Mjlab-SitStand-Flat-OxDuck"
BACKLASH_DEG = 3.0        # 每个舵机关节后面串的齿隙关节的总活动量（度），即 ±1.5°，同 XGO a4c78aa 和啄地配方
SERVO_JOINTS = (r"^(?!passive_).*",)   # 齿隙关节叫 passive_<关节>_backlash，不算舵机关节
HEAD_BODIES = ("neck", "neck_pitch", "yaw_roll_motion", "jaw_soft")   # 头部重心随机的零件，同 XGO 的 xgoduck_physics.py
NECK_CMD_MAX = math.radians(36)   # 颈俯仰指令上限，同 XGO a4c78aa 的 _xgoduck_sitstand_cfg（见文件开头）

STAND_HIP, STAND_KNEE, STAND_ANKLE = math.radians(28.0), 0.0049, math.radians(28.0) - (0.4579 - 0.4530)   # 写法同啄地配方
SIT_KNEE, SIT_HIP, SIT_ANKLE = 1.10, 0.55, 0.0   # rad；官方是 ±1.35 / ∓0.4079，11-17 试过，真机坐到底后来回摆（见文件开头）
SIT_Z, STAND_Z = 0.0675, 0.115                   # m
SIT_LEGS = {1: 0.0, 2: -SIT_HIP, 3: SIT_KNEE, 4: SIT_ANKLE, 10: 0.0, 11: SIT_HIP, 12: -SIT_KNEE, 13: -SIT_ANKLE}   # 序号同官方 SITTING_TARGET_OVERRIDES，头听指令


# 同 XGO a4c78aa 的 XGODUCK_GETUP_COLLISION（和啄地配方相同）：所有零件都碰地面（第 0 位）；零件之间头和躯干互碰（第 1 位），
# 头和两只脚、两只脚之间互碰（第 2 位）。之前（XGO fa621fc 的 XGODUCK_COLLISION）零件之间只有头和躯干互碰。
COLLISION = CollisionCfg(
    geom_names_expr=(".*_collision",),
    contype={r"^head_collision$": 7, r"^trunk_collision$": 3, r"^(left|right)_foot_collision$": 5, ".*_collision": 1},
    conaffinity={r"^head_collision$": 6, r"^trunk_collision$": 2, r"^(left|right)_foot_collision$": 4, ".*_collision": 0},
    condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
    priority={r"^(left|right)_foot_collision$": 1},
    friction={r"^(left|right)_foot_collision$": (1.0,)},
)


def _get_spec():
    """加载机身模型，给每个舵机关节串一个齿隙关节。

    做法和参数同啄地配方和官方的 add_backlash.py（XGO 用它生成 robot_allcollisions_backlash.xml）：同一段身体、同一根轴、
    紧跟在舵机关节后面，阻尼 0.01、电枢惯量 0.001、无摩擦，限位用最硬的稳定设置（0.01 s = 2 × 5 ms 物理步）。
    """
    spec = mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))
    half = math.radians(BACKLASH_DEG) / 2
    for joint in [j for j in spec.joints if j.type == mujoco.mjtJoint.mjJNT_HINGE]:
        joint.parent.add_joint(
            name=f"passive_{joint.name}_backlash", type=mujoco.mjtJoint.mjJNT_HINGE, axis=joint.axis, pos=joint.pos,
            range=[-half, half], limited=mujoco.mjtLimited.mjLIMITED_TRUE, damping=0.01, frictionloss=0.0, armature=0.001,
            solref_limit=[0.01, 1.0], solimp_limit=[0.95, 0.999, 0.0001, 0.5, 2.0])
    return spec


def _make_robot():
    """官方坐站任务的机器人配置，换身体、碰撞规则、舵机和站姿。不改官方那份共用对象。

    舵机同 XGO a4c78aa 所有任务共用的那一套（和啄地配方相同）：位置环读齿隙之后的角度（BacklashEncoderBamActuatorCfg），
    指令延迟 0～6 个物理步（5 ms 一步，0～30 ms）。
    """
    base = MICRODUCK_STANDUP_ROBOT_CFG
    actuators = tuple(
        BacklashEncoderBamActuatorCfg(**{
            **{f.name: getattr(a, f.name) for f in dataclasses.fields(a)},
            "per_joint_motors": (), "motor_name": None, "model": None, "json_path": str(ACTUATOR_JSON), "kp_fw": 5.0,
            "vin_range": (7.4, 8.0), "vin_min": 7.0, "delay_min_lag": 0, "delay_max_lag": 6})
        for a in base.articulation.actuators)
    stand = dict(base.init_state.joint_pos)
    for side, s in (("left", -1.0), ("right", 1.0)):
        for name, v in (("hip_pitch", s * STAND_HIP), ("knee", s * STAND_KNEE), ("ankle", -s * STAND_ANKLE)):
            key = rf".*{side}_{name}.*"
            assert key in stand, key
            stand[key] = v
    # 站姿的关节名是不带开头的正则，会连齿隙关节一起匹配上；齿隙关节定在 0，其余的排除 passive_ 开头的（同 XGO、啄地配方）。
    joint_pos = {r"^passive_.*_backlash$": 0.0,
                 **{r"^(?!passive_)" + k.lstrip("^"): v for k, v in stand.items()}}
    return dataclasses.replace(base, spec_fn=_get_spec, collisions=(COLLISION,),
                               init_state=dataclasses.replace(base.init_state, joint_pos=joint_pos),
                               articulation=dataclasses.replace(base.articulation, actuators=actuators))


def _exclude_backlash(value):
    """xgoduck_physics.py 的同名函数。奖励参数里按正则选关节的，都排除齿隙关节；写全名的不动。"""
    if isinstance(value, SceneEntityCfg):
        if value.name == "robot" and value.joint_names:
            patterns = (value.joint_names,) if isinstance(value.joint_names, str) else value.joint_names
            value.joint_names = tuple(
                p if "_backlash" in p or re.fullmatch(r"[A-Za-z0-9_]+", p) else r"^(?!passive_.*_backlash)" + p.lstrip("^")
                for p in patterns)
    elif isinstance(value, dict):
        for child in value.values():
            _exclude_backlash(child)
    elif isinstance(value, (tuple, list)):
        for child in value:
            _exclude_backlash(child)


def _set_xgo_physics(cfg):
    """同 XGO a4c78aa 的 configure_xgoduck_physics（舵机在 _make_robot 里），和啄地配方的同名函数相同。要在奖励都加完以后调。"""
    cfg.sim.mujoco.timestep, cfg.decimation = 0.005, 4
    cfg.events["foot_friction"].params.update(ranges=(0.2, 0.8), distribution="uniform")
    cfg.events["randomize_joint_friction"].params["scale_range"] = (0.9, 1.3)
    head = cfg.events["randomize_head_com"].params
    head["asset_cfg"] = dataclasses.replace(head["asset_cfg"], body_names=HEAD_BODIES)
    cfg.events["randomize_mass_inertia"] = EventTermCfg(
        func=dr.pseudo_inertia, mode="startup",
        params={"asset_cfg": SceneEntityCfg("robot", body_names=("trunk_base",)),
                "alpha_range": (math.log(0.95) / 2.0, math.log(1.05) / 2.0)})

    servo = lambda: SceneEntityCfg("robot", joint_names=SERVO_JOINTS)   # noqa: E731
    reset = cfg.events["reset_robot_joints"]
    reset.params["asset_cfg"] = servo()
    passive_reset = deepcopy(reset)
    passive_reset.params.update(asset_cfg=SceneEntityCfg("robot", joint_names=(r"^passive_.*",)),
                                position_range=(0.0, 0.0), velocity_range=(0.0, 0.0))
    events = {}
    for name, event in cfg.events.items():   # 齿隙关节归零紧跟在舵机关节复位后面，在坐着出生（set_ground_state）之前
        events[name] = event
        if name == "reset_robot_joints":
            events["reset_passive_joints"] = passive_reset
    cfg.events = events
    for name in ("encoder_bias", "randomize_armature"):
        cfg.events[name].params["asset_cfg"] = servo()
    for group in ("actor", "critic"):
        for name in ("joint_pos", "joint_vel"):
            cfg.observations[group].terms[name].params["asset_cfg"] = servo()
    make_backlash_variant(cfg, cfg.scene.entities["robot"])   # 观测的关节角、关节速度换成齿隙之后的
    cfg.rewards["dof_pos_limits"].params["asset_cfg"] = servo()
    for reward in cfg.rewards.values():
        if reward is not None:
            _exclude_backlash(reward.params)


def _cap_neck_command(cfg):
    """颈俯仰指令（头部指令第 0 维）各阶段的上限截到 +36°，同 XGO a4c78aa。"""
    for stage in cfg.curriculum["head_pose_range"].params["range_stages"]:
        ranges = list(stage["ranges"])
        lo, hi = ranges[0]
        ranges[0] = (lo, min(hi, NECK_CMD_MAX))
        stage["ranges"] = tuple(ranges)


def _set_targets(cfg):
    """坐姿和高度目标。高度算法同 XGO：出生坐高到坐高 + 15 mm、站高 ± 5 mm，直立窗口坐高 + 15 mm 到站高 − 15 mm。"""
    r = cfg.rewards
    for name in ("posture_pose_legs", "posture_pose_l1", "posture_composite"):
        r[name].params["sit_overrides"] = SIT_LEGS
    for name in ("posture_height", "posture_height_sharp", "posture_height_l1", "posture_stillness", "posture_composite"):
        r[name].params.update(sit_z=SIT_Z, stand_z=STAND_Z)
    r["rise_bootstrap"].params["max_height"] = STAND_Z + 0.010
    r["upright_while_tall"].params.update(height_low=SIT_Z + 0.015, height_high=STAND_Z - 0.015)
    cfg.commands["twist"].sit_z, cfg.commands["twist"].stand_z = SIT_Z, STAND_Z
    cfg.events["reset_base"].params["pose_range"]["z"] = (STAND_Z - 0.005, STAND_Z + 0.005)
    cfg.events["set_ground_state"].params.update(
        sitting_joint_overrides=SIT_LEGS, sitting_z_min=SIT_Z, sitting_z_max=SIT_Z + 0.015,
        standing_z_min=STAND_Z - 0.005, standing_z_max=STAND_Z + 0.005)


def make_oxduck_sitstand_env_cfg(play: bool = False):
    cfg = deepcopy(make_microduck_sitstand_env_cfg(play=play))   # 官方的任务函数之间共用嵌套的默认对象，先复制再改（同 XGO、啄地配方）
    cfg.scene.entities = {"robot": _make_robot()}
    _set_targets(cfg)
    _cap_neck_command(cfg)
    _set_xgo_physics(cfg)
    return cfg


OxduckSitStandRlCfg = dataclasses.replace(
    MicroduckSitStandRlCfg, logger="tensorboard", experiment_name="oxduck_sitstand", run_name="oxduck",
    upload_model=False, max_iterations=5000)

register_mjlab_task(
    task_id=TASK,
    env_cfg=make_oxduck_sitstand_env_cfg(),
    play_env_cfg=make_oxduck_sitstand_env_cfg(play=True),
    rl_cfg=OxduckSitStandRlCfg,
    runner_cls=MicroduckOnPolicyRunner,
)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()
