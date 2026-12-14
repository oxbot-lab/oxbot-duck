"""Oxbot roulade task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations

import dataclasses
import math
import re
from copy import deepcopy

import mujoco
import torch
from mjlab.envs.mdp import dr
from mjlab.managers import EventTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.tasks.registry import register_mjlab_task
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.actuator import BacklashEncoderBamActuatorCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_STANDUP_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks import mdp as microduck_mdp
from mjlab_microduck.tasks.backlash import make_backlash_variant
from mjlab_microduck.tasks.microduck_roulade_env_cfg import STAND_Z as OFFICIAL_STAND_Z
from mjlab_microduck.tasks.microduck_roulade_env_cfg import MicroduckRouladeRlCfg, make_microduck_roulade_env_cfg

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR
TASK = "Mjlab-Roulade-Flat-OxDuck"
STAND_Z = 0.115           # m，和官方 STAND_Z 相同，所以落地高度、落地减振的高度带、团身出生高度都不改
STAND_HIP, STAND_KNEE, STAND_ANKLE = math.radians(28.0), 0.0049, math.radians(28.0) - (0.4579 - 0.4530)   # 写法同啄地、坐站、起身配方
BACKLASH_DEG = 3.0        # 每个舵机关节后面串的齿隙关节的总活动量（度），即 ±1.5°，同 XGO a4c78aa 的 robot_allcollisions_backlash.xml
SERVO_JOINTS = (r"^(?!passive_).*",)   # 齿隙关节叫 passive_<关节>_backlash，不算舵机关节
HEAD_BODIES = ("neck", "neck_pitch", "yaw_roll_motion", "jaw_soft")   # 头部重心随机的零件，同 XGO 的 xgoduck_physics.py
HEAD_TOP_AXIS = (1.0, 0.0, 0.0)   # jaw_soft 坐标系里的头顶朝向：XGO 的定法"站姿时竖直向上"；官方的值是 (0.882, 0.0, 0.471)，见文件开头
GROUND_CLEARANCE = 0.0005         # m，出生时碰撞块最低点离地，同 XGO
assert math.isclose(OFFICIAL_STAND_Z, STAND_Z), f"官方 STAND_Z 变成 {OFFICIAL_STAND_Z}，高度目标要像 XGO 那样重算"

COLLISION = CollisionCfg(   # 同 XGO 的 XGODUCK_COLLISION：所有零件都碰地面，零件之间只有躯干和头互碰
    geom_names_expr=(".*_collision",),
    contype={r"^(trunk_collision|head_collision)$": 3, ".*_collision": 1},
    conaffinity={r"^(trunk_collision|head_collision)$": 2, ".*_collision": 0},
    condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
    priority={r"^(left|right)_foot_collision$": 1},
    friction={r"^(left|right)_foot_collision$": (1.0,)},
)


def reset_roulade_state(env, env_ids, head_top_axis=HEAD_TOP_AXIS, **params):
    env._oxduck_head_top_axis = head_top_axis
    microduck_mdp.reset_roulade_state(env, env_ids, **params)


def reset_root_to_ground(env, env_ids, clearance=GROUND_CLEARANCE, asset_cfg=SceneEntityCfg("robot")):
    """所有出生事件写完关节和朝向以后，把整机竖直平移到"碰撞块最低点离地 clearance"。

    照抄 XGO a4c78aa 的 mdp.reset_root_to_ground（Apache-2.0；官方 mdp 没有）。只在临时高度上算一遍运动学，不做接触求解；
    网格取顶点（超过 128 个先取凸包上的顶点），别的形状按解析式算最低点。
    """
    if env_ids is None or len(env_ids) == 0:
        return
    import mujoco_warp as mjwarp
    import warp as wp
    from scipy.spatial import ConvexHull, QhullError

    asset = env.scene[asset_cfg.name]
    cache = env.__dict__.setdefault("_ground_support_cache", {})
    if id(asset) not in cache:
        model = env.sim.mj_model
        geometry = []
        for g in asset.data.indexing.geom_ids.tolist():
            if not (model.geom_contype[g] or model.geom_conaffinity[g]):
                continue
            kind = int(model.geom_type[g])
            points = None
            if kind == mujoco.mjtGeom.mjGEOM_MESH:
                mesh = model.geom_dataid[g]
                start, count = model.mesh_vertadr[mesh], model.mesh_vertnum[mesh]
                vertices = model.mesh_vert[start:start + count].copy()
                if count > 128:
                    try:
                        vertices = vertices[ConvexHull(vertices).vertices]
                    except QhullError:
                        pass
                points = torch.tensor(vertices, dtype=torch.float32, device=env.device)
            geometry.append((g, kind, points, torch.tensor(model.geom_size[g], device=env.device, dtype=torch.float32)))
        if not geometry:
            raise ValueError("贴地出生要有碰撞块")
        cache[id(asset)] = geometry

    with wp.ScopedDevice(env.sim.wp_device):
        mjwarp.kinematics(env.sim.wp_model, env.sim.wp_data)
    bottom = torch.full((len(env_ids),), torch.inf, device=env.device)
    for g, kind, points, size in cache[id(asset)]:
        row = env.sim.data.geom_xmat[env_ids, g].reshape(-1, 3, 3)[:, 2, :]
        z = env.sim.data.geom_xpos[env_ids, g, 2]
        if points is not None:
            z = z + (row @ points.T).amin(dim=-1)
        elif kind == mujoco.mjtGeom.mjGEOM_SPHERE:
            z = z - size[0]
        elif kind == mujoco.mjtGeom.mjGEOM_BOX:
            z = z - (row.abs() * size).sum(dim=-1)
        elif kind == mujoco.mjtGeom.mjGEOM_CAPSULE:
            z = z - size[0] - row[:, 2].abs() * size[1]
        elif kind == mujoco.mjtGeom.mjGEOM_CYLINDER:
            z = z - size[0] * row[:, :2].norm(dim=-1) - size[1] * row[:, 2].abs()
        elif kind == mujoco.mjtGeom.mjGEOM_ELLIPSOID:
            z = z - (row * size).norm(dim=-1)
        else:
            raise ValueError(f"不认识的碰撞形状：{kind}")
        bottom = torch.minimum(bottom, z)
    root_z = int(asset.data.indexing.free_joint_q_adr[2])
    ground_z = env.scene.terrain.env_origins[env_ids, 2]
    env.sim.data.qpos[env_ids, root_z] += ground_z + clearance - bottom


def _get_spec():
    """机身模型加载后给每个舵机关节串一个齿隙关节。

    做法和参数同啄地配方，同官方的 add_backlash.py（XGO 用它生成 robot_allcollisions_backlash.xml）：同一段身体、同一根轴、
    紧跟在舵机关节后面，阻尼 0.01、电枢惯量 0.001、无摩擦，限位用最硬的稳定设置（0.01 s = 2 × 5 ms 物理步）。
    """
    spec = mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))
    assert not spec.compiler.degree
    half = math.radians(BACKLASH_DEG) / 2
    for joint in [j for j in spec.joints if j.type == mujoco.mjtJoint.mjJNT_HINGE]:
        joint.parent.add_joint(
            name=f"passive_{joint.name}_backlash", type=mujoco.mjtJoint.mjJNT_HINGE, axis=joint.axis, pos=joint.pos,
            range=[-half, half], limited=mujoco.mjtLimited.mjLIMITED_TRUE, damping=0.01, frictionloss=0.0, armature=0.001,
            solref_limit=[0.01, 1.0], solimp_limit=[0.95, 0.999, 0.0001, 0.5, 2.0])
    return spec


def _make_robot():
    """官方前滚翻任务的机器人配置，换机身模型、碰撞规则、舵机和站姿。用 replace 复制，不改官方那份共用对象。

    舵机同 XGO a4c78aa 所有任务共用的那一套：位置环读齿隙之后的角度（BacklashEncoderBamActuatorCfg），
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
    # 站姿的关节名是不带开头的正则，会连齿隙关节一起匹配上；齿隙关节定在 0，其余的排除 passive_ 开头的（同 XGO）。
    joint_pos = {r"^passive_.*_backlash$": 0.0,
                 **{r"^(?!passive_)" + k.lstrip("^"): v for k, v in stand.items()}}
    return dataclasses.replace(base, spec_fn=_get_spec, collisions=(COLLISION,),
                               init_state=dataclasses.replace(base.init_state, joint_pos=joint_pos),
                               articulation=dataclasses.replace(base.articulation, actuators=actuators))


def _set_contacts_and_nan_guards(cfg):
    """同 XGO 的 _configure_robot（xgoduck_tricks_env_cfg.py）：接触上限和求解器给翻滚落地留余量，NaN 多一层保护。"""
    cfg.sim.nconmax = 200
    cfg.sim.mujoco.iterations = 30
    cfg.sim.mujoco.ls_iterations = 50
    cfg.terminations["nan_state"].params["sensor_names"] = ("feet_ground_contact",)
    for group in cfg.observations.values():
        for term in group.terms.values():
            if term.func.__name__ == "foot_contact_forces":
                term.func = microduck_mdp.foot_contact_forces_safe


def _set_spawn(cfg, play):
    """同 XGO 的 make_xgoduck_roulade_env_cfg 里出生那部分。高度相关的参数 XGO 按它的站高移，我们站高同官方，只把站着出生的高度写成站高 ± 5 mm（数值没变）。"""
    cfg.events["reset_base"].params["pose_range"]["z"] = (0.0, 0.0)   # 高度由后面的贴地一步定
    cfg.events.pop("base_com")                                        # 官方留下的旧项，选中的零件是空的
    spawn = cfg.events["set_roulade_state"]
    spawn.func = reset_roulade_state
    spawn.params.update(standing_z_min=STAND_Z - 0.005, standing_z_max=STAND_Z + 0.005, head_top_axis=HEAD_TOP_AXIS)
    cfg.events["ground_roulade_reset"] = EventTermCfg(func=reset_root_to_ground, mode="reset", params={"clearance": GROUND_CLEARANCE})
    if play:   # 回放只从站姿出生；训练保留"从半路出生"的课程
        spawn.params.update(standing_prob=1.0, midroll_prob=0.0)
        cfg.curriculum.pop("roulade_spawn_mix")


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
    """同 XGO a4c78aa 的 configure_xgoduck_physics（舵机在 _make_robot 里），写法同啄地配方。要在事件都加完以后调。"""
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
    for name, event in cfg.events.items():   # 齿隙关节归零紧跟在舵机关节复位后面，在出生姿势和贴地之前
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


def make_oxduck_roulade_env_cfg(play: bool = False):
    cfg = deepcopy(make_microduck_roulade_env_cfg(play=play))   # 官方的任务函数之间共用嵌套的默认对象，先复制再改（同 XGO）
    cfg.scene.entities = {"robot": _make_robot()}
    _set_contacts_and_nan_guards(cfg)
    _set_spawn(cfg, play)
    _set_xgo_physics(cfg)
    return cfg


# Mirror loss is disabled for the roll task.
# 总轮数 10000 同官方和 XGO，每 250 轮存一张
OxduckRouladeRlCfg = dataclasses.replace(
    MicroduckRouladeRlCfg, logger="tensorboard", experiment_name="oxduck_roulade", run_name="oxduck", upload_model=False,
    algorithm=dataclasses.replace(MicroduckRouladeRlCfg.algorithm, symmetry_cfg=None))

register_mjlab_task(
    task_id=TASK,
    env_cfg=make_oxduck_roulade_env_cfg(),
    play_env_cfg=make_oxduck_roulade_env_cfg(play=True),
    rl_cfg=OxduckRouladeRlCfg,
    runner_cls=MicroduckOnPolicyRunner,
)
