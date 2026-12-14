"""Oxbot ballkick task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations
from copy import deepcopy

import dataclasses
import math

import mujoco
from mjlab.managers import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.tasks.registry import register_mjlab_task
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_STANDUP_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks import mdp as microduck_mdp
from mjlab_microduck.tasks.microduck_ball_kick_env_cfg import MicroduckBallKickRlCfg, make_microduck_ball_kick_env_cfg

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, V1_MODEL_DIR as MODEL_DIR
TASKS = {"left": "Mjlab-BallKick-Left-Flat-OxDuck", "right": "Mjlab-BallKick-Right-Flat-OxDuck"}
TASK_LEFT, TASK_RIGHT = TASKS["left"], TASKS["right"]
STAND_Z = 0.115                                   # m，V1 站定实测 114～117 mm，和官方相同
BALL_OFFSET_X, BALL_OFFSET_ABS_Y = 0.09, 0.042    # m，球心在机器人朝向系里的位置，官方值（V1 脚的位置和官方相同，见文件头）

COLLISION = CollisionCfg(   # 同 XGO 的 XGODUCK_COLLISION：所有零件都碰地面和球，零件之间只有躯干和头互碰
    geom_names_expr=(".*_collision",),
    contype={r"^(trunk_collision|head_collision)$": 3, ".*_collision": 1},
    conaffinity={r"^(trunk_collision|head_collision)$": 2, ".*_collision": 0},
    condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
    priority={r"^(left|right)_foot_collision$": 1},
    friction={r"^(left|right)_foot_collision$": (1.0,)},
)


def _get_spec():
    return mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))


def _make_robot():
    """官方踢球任务的机器人配置，换身体、碰撞规则和舵机。用 replace 复制，不改官方那份共用对象。"""
    base = MICRODUCK_STANDUP_ROBOT_CFG
    actuators = tuple(
        dataclasses.replace(a, per_joint_motors=(), motor_name=None, model=None, json_path=str(ACTUATOR_JSON), kp_fw=5.0,
                            vin_range=(7.4, 8.0), vin_min=7.0, delay_min_lag=1, delay_max_lag=1)
        for a in base.articulation.actuators)
    return dataclasses.replace(base, spec_fn=_get_spec, collisions=(COLLISION,),
                               articulation=dataclasses.replace(base.articulation, actuators=actuators))


def _set_physics_and_randomization(cfg):
    """同 XGO 的 configure_xgoduck_physics（4 ms × 5，关躯干质量随机）；再把头部重心随机列表里的 bearing_roll 去掉。"""
    cfg.sim.mujoco.timestep, cfg.decimation = 0.004, 5
    cfg.events.pop("randomize_mass_inertia", None)
    head = cfg.events["randomize_head_com"].params
    head["asset_cfg"] = dataclasses.replace(
        head["asset_cfg"], body_names=tuple(b for b in head["asset_cfg"].body_names if b != "bearing_roll"))


def _set_contacts_and_nan_guards(cfg):
    """同 XGO 的 _configure_robot（xgoduck_tricks_env_cfg.py）：接触上限和求解器给球和 15 块碰撞留余量，NaN 多一层保护。"""
    cfg.sim.nconmax = 200
    cfg.sim.mujoco.iterations = 30
    cfg.sim.mujoco.ls_iterations = 50
    cfg.terminations["nan_state"].params["sensor_names"] = ("feet_ground_contact",)
    for group in cfg.observations.values():
        for term in group.terms.values():
            if term.func.__name__ == "foot_contact_forces":
                term.func = microduck_mdp.foot_contact_forces_safe


def _set_heading_and_grip(cfg):
    """我们自己加的（见文件头）：踢完不许转身，支撑脚别靠抓地。"""
    cfg.rewards["heading_hold"] = RewardTermCfg(func=microduck_mdp.heading_hold_reward, weight=3.0, params={"std": 0.35})
    cfg.rewards["hip_yaw_hold"] = RewardTermCfg(func=microduck_mdp.joint_deviation_l1, weight=-2.0,
                                                params={"asset_cfg": SceneEntityCfg("robot", joint_names=(r".*hip_yaw.*",))})
    cfg.events["set_ground_state"].params["sitting_tilt_max"] = math.radians(8.0)
    cfg.events["foot_friction"].params["ranges"] = (0.4, 1.3)


def _set_heights(cfg):
    """站高按 V1 的 STAND_Z ±5 mm，做法同 XGO（官方 0.11～0.12，数值上和 V1 的一样）。"""
    cfg.events["reset_base"].params["pose_range"]["z"] = (STAND_Z - 0.005, STAND_Z + 0.005)
    spawn = cfg.events["set_ground_state"].params
    spawn["standing_z_min"], spawn["standing_z_max"] = STAND_Z - 0.005, STAND_Z + 0.005
    cfg.rewards["height_stand"].params["target_height"] = STAND_Z


def make_oxduck_ballkick_env_cfg(kick_foot: str, play: bool = False):
    assert kick_foot in TASKS, kick_foot
    cfg = deepcopy(make_microduck_ball_kick_env_cfg(play=play, kick_foot=kick_foot))
    cfg.scene.entities["robot"] = _make_robot()   # 只换机器人，球实体和次序（robot 在前）照官方
    _set_physics_and_randomization(cfg)
    _set_contacts_and_nan_guards(cfg)
    _set_heights(cfg)
    _set_heading_and_grip(cfg)
    cfg.events["reset_ball"].params["offset"] = (
        BALL_OFFSET_X, -BALL_OFFSET_ABS_Y if kick_foot == "right" else BALL_OFFSET_ABS_Y)   # 右脚 -y，左脚 +y，同官方和 XGO
    return cfg


_RL = dataclasses.replace(MicroduckBallKickRlCfg, logger="tensorboard", run_name="oxduck", upload_model=False)
RL_CFGS = {foot: dataclasses.replace(_RL, experiment_name=f"oxduck_ball_kick_{foot}") for foot in TASKS}   # 10000 轮同官方和 XGO

for _foot, _task in TASKS.items():
    register_mjlab_task(
        task_id=_task,
        env_cfg=make_oxduck_ballkick_env_cfg(_foot),
        play_env_cfg=make_oxduck_ballkick_env_cfg(_foot, play=True),
        rl_cfg=RL_CFGS[_foot],
        runner_cls=MicroduckOnPolicyRunner,
    )
