"""Oxbot walk task, adapted from oxduck_rl and LuwuDynamics/xgoduck_rl."""
from __future__ import annotations

import dataclasses
import math
import re
from copy import deepcopy

import mujoco
import torch
from mjlab.managers import RewardTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.tasks.registry import register_mjlab_task
from mjlab.tasks.velocity.mdp.velocity_command import UniformVelocityCommand
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.actuator import BacklashEncoderBamActuatorCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_WALK_ROBOT_CFG
from mjlab_microduck.tasks import MicroduckOnPolicyRunner
from mjlab_microduck.tasks.backlash import make_backlash_variant
from mjlab_microduck.tasks.mdp import VelocityCommandCommandOnly, VelocityCommandCommandOnlyCfg
from mjlab_microduck.tasks.microduck_velocity_env_cfg import MicroduckRlCfg, make_microduck_velocity_env_cfg

from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR, HEAD_LIMITS
TASK = "Mjlab-Velocity-Flat-OxDuck"
# Total simulated backlash in degrees. The HD1910 encoder does not observe this play.
BACKLASH_DEG = 0.0
SERVO_JOINTS = (r"^(?!passive_).*",)   # 回差关节叫 passive_<关节>_backlash，不算舵机关节
HEAD_BODIES = ("neck", "neck_pitch", "yaw_roll_motion", "jaw_soft")
# 髋偏航限位（rad）：官方 cfe1c2a robot_walk.xml 的值，左 −25°～30°、右 −30°～25°。
HIP_YAW_RANGE = {"left_hip_yaw": (-0.4363323129985824, 0.5235987755982988), "right_hip_yaw": (-0.523598775598297, 0.43633231299858416)}
# 站姿（出生姿势，也是动作和观测的零点、姿势奖励的目标）：髋 28°，膝 0.28°、踝比髋小 0.28° 同官方，躯干水平。
# 数和啄地、坐站、起身、前滚翻配方相同（一份固件只有一组站姿）。
STAND_HIP, STAND_KNEE, STAND_ANKLE = math.radians(28.0), 0.0049, math.radians(28.0) - (0.4579 - 0.4530)
# The four head command channels use the measured firmware joint limits.
HEAD_JOINTS = ("neck_pitch", "head_pitch", "head_yaw", "head_roll")   # 头部指令 4 格的顺序
HEAD_CMD_MARGIN = 0.9   # 只给到"站姿到窗口边"的九成；留一成是官方定头部指令范围的做法
# 出生时躯干的高度（m）：上面这个站姿下鞋底最低点离地 1 mm。定法同 XGO 的 XGODUCK_STAND_Z（同一算法算 XGO 机身得 0.139157，它写的是 0.139158）。
# 站姿或机身模型变了要重算。新模型和上一版只有头的重量不同，髋 28° 时都是 0.116608（髋 26.0° 时 0.116502）。
STAND_Z = 0.116608
# Minimum in-place turn command as a fraction of the 1.5 rad/s maximum.
TURN_MIN_FRACTION = 0.4

COLLISION = CollisionCfg(   # XGO 的碰撞规则套在它的走路模型上的结果：只有两只脚，只碰地面，两脚之间不碰
    geom_names_expr=(r"^(left|right)_foot_collision$",),
    contype=1,
    conaffinity=0,
    condim=3,
    priority=1,
    friction=(1.0,),
)


def _head_joint_ranges(spec):
    """头颈 4 个关节在仿真里的限位（rad）：让软限位（限位向中间收一成，超出就罚）落在固件窗口上；模型的软限位更窄的那一头不放宽。"""
    factor = MICRODUCK_WALK_ROBOT_CFG.articulation.soft_joint_pos_limit_factor
    ranges = {}
    for name in HEAD_JOINTS:
        lo, hi = (float(v) for v in spec.joint(name).range)
        mid, half = (lo + hi) / 2, (hi - lo) / 2
        soft_lo, soft_hi = max(mid - factor * half, HEAD_LIMITS[name][0]), min(mid + factor * half, HEAD_LIMITS[name][1])
        mid, half = (soft_lo + soft_hi) / 2, (soft_hi - soft_lo) / (2 * factor)
        assert lo <= mid - half and mid + half <= hi, (name, lo, hi, mid - half, mid + half)   # 只收不放
        ranges[name] = (mid - half, mid + half)
    return ranges


def _get_spec():
    """机身模型加载后改 6 个关节的限位（髋偏航用官方的，头颈 4 个按固件窗口收），再给每个舵机关节串一个回差关节。

    做法和参数同官方的 add_backlash.py（XGO 用它生成 robot_walk_backlash.xml）：同一段身体、同一根轴、紧跟在舵机关节后面，
    阻尼 0.01、电枢惯量 0.001、无摩擦，限位用最硬的稳定设置。编译结果和脚本生成的逐项相同。
    """
    spec = mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))
    assert not spec.compiler.degree
    for name, rng in {**HIP_YAW_RANGE, **_head_joint_ranges(spec)}.items():
        spec.joint(name).range = list(rng)
    half = math.radians(BACKLASH_DEG) / 2
    for joint in [j for j in spec.joints if j.type == mujoco.mjtJoint.mjJNT_HINGE] if BACKLASH_DEG > 0 else []:
        joint.parent.add_joint(
            name=f"passive_{joint.name}_backlash", type=mujoco.mjtJoint.mjJNT_HINGE, axis=joint.axis, pos=joint.pos,
            range=[-half, half], limited=mujoco.mjtLimited.mjLIMITED_TRUE, damping=0.01, frictionloss=0.0, armature=0.001,
            solref_limit=[0.01, 1.0], solimp_limit=[0.95, 0.999, 0.0001, 0.5, 2.0])
    return spec


def _make_robot():
    """官方走路任务的机器人配置，换机身模型、碰撞规则、舵机和站姿。用 replace 复制，不改官方那份共用对象。"""
    base = MICRODUCK_WALK_ROBOT_CFG
    stand = dict(base.init_state.joint_pos)
    for side, s in (("left", -1.0), ("right", 1.0)):
        for name, v in (("hip_pitch", s * STAND_HIP), ("knee", s * STAND_KNEE), ("ankle", -s * STAND_ANKLE)):
            key = rf".*{side}_{name}.*"
            assert key in stand, key
            stand[key] = v
    actuators = tuple(
        BacklashEncoderBamActuatorCfg(**{
            **{f.name: getattr(a, f.name) for f in dataclasses.fields(a)},
            "per_joint_motors": (), "motor_name": None, "model": None, "json_path": str(ACTUATOR_JSON), "kp_fw": 5.0,
            "vin_range": (7.4, 8.0), "vin_min": 7.0, "delay_min_lag": 1, "delay_max_lag": 6})
        for a in base.articulation.actuators)
    # 站姿的关节名是不带开头的正则，会连回差关节一起匹配上；回差关节定在 0，其余的排除 passive_ 开头的。
    joint_pos = {**({r"^passive_.*_backlash$": 0.0} if BACKLASH_DEG > 0 else {}),
                 **{r"^(?!passive_)" + k.lstrip("^"): v for k, v in stand.items()}}
    return dataclasses.replace(base, spec_fn=_get_spec, collisions=(COLLISION,),
                               init_state=dataclasses.replace(base.init_state, pos=(0.0, 0.0, STAND_Z), joint_pos=joint_pos),
                               articulation=dataclasses.replace(base.articulation, actuators=actuators))


# ---------- 以下几个函数和指令类是 xgoduck_rl a4c78aa 的原样（服务器上装的官方 cfe1c2a 里没有） ----------

def track_angular_velocity_split_std(env, std, xy_std, command_name, asset_cfg=SceneEntityCfg("robot")):
    """mdp.py。偏航用自己的容差，横滚俯仰角速度照旧压着。"""
    command = env.command_manager.get_command(command_name)
    actual = env.scene[asset_cfg.name].data.root_link_ang_vel_b
    yaw_error = torch.square(command[:, 2] - actual[:, 2]) / std**2
    xy_error = torch.sum(torch.square(actual[:, :2]), dim=-1) / xy_std**2
    return torch.exp(-yaw_error - xy_error)


def joint_pos_l1_when_standing(env, asset_cfg=SceneEntityCfg("robot"), command_name="twist",
                               linear_threshold=0.03, angular_threshold=1e-6):
    """mdp.py。平移指令低于阈值、且没有转向指令时，关节偏离站姿的 L1。按指令判断，不按实际运动：顶在限位上停住也照罚。"""
    command = env.command_manager.get_command(command_name)
    low_speed = torch.linalg.vector_norm(command[:, :2], dim=-1) < linear_threshold
    no_turn = command[:, 2].abs() <= angular_threshold
    asset = env.scene[asset_cfg.name]
    error = asset.data.joint_pos[:, asset_cfg.joint_ids] - asset.data.default_joint_pos[:, asset_cfg.joint_ids]
    return error.abs().sum(dim=-1) * (low_speed & no_turn)


def air_time_center_bonus(air_time, threshold_min=0.125, threshold_max=0.30, center_bonus=0.5):
    """xgoduck_walk_rewards.py。每只脚的加分：区间中点 center_bonus，按抛物线降到两端为 0。"""
    if threshold_max <= threshold_min:
        raise ValueError("threshold_max must exceed threshold_min")
    if center_bonus < 0:
        raise ValueError("center_bonus must be nonnegative")
    midpoint = (threshold_min + threshold_max) * 0.5
    half_width = (threshold_max - threshold_min) * 0.5
    in_range = (air_time > threshold_min) & (air_time < threshold_max)
    bump = (1.0 - ((air_time - midpoint) / half_width).square()).clamp(min=0.0)
    return bump * in_range * center_bonus


def feet_air_time_centered(env, sensor_name, threshold_min=0.125, threshold_max=0.30, command_name=None,
                           command_threshold=0.5, center_bonus=0.5):
    """xgoduck_walk_rewards.py。官方的腾空时间奖励原样保留，再加上面的中段加分。"""
    from mjlab.tasks.velocity.mdp.rewards import feet_air_time

    base = feet_air_time(env, sensor_name=sensor_name, threshold_min=threshold_min, threshold_max=threshold_max,
                         command_name=command_name, command_threshold=command_threshold)
    current_air_time = env.scene[sensor_name].data.current_air_time
    assert current_air_time is not None
    bonus = air_time_center_bonus(current_air_time, threshold_min, threshold_max, center_bonus).sum(dim=1)
    if command_name is not None:
        command = env.command_manager.get_command(command_name)
        if command is not None:
            active = (torch.linalg.vector_norm(command[:, :2], dim=1) + command[:, 2].abs()) > command_threshold
            bonus = bonus * active
    return base + bonus


def joint_pos_soft_limit_count(env, asset_cfg):
    """xgoduck_walk_rewards.py。超出软限位的关节个数，和超出多少无关；权重 −1，两个关节顶着就是每拍 −2。"""
    asset = env.scene[asset_cfg.name]
    limits = asset.data.soft_joint_pos_limits
    assert limits is not None
    position = asset.data.joint_pos[:, asset_cfg.joint_ids]
    lower = limits[:, asset_cfg.joint_ids, 0]
    upper = limits[:, asset_cfg.joint_ids, 1]
    outside = (position < lower) | (position > upper)
    return outside.to(position.dtype).sum(dim=-1)


class OxduckVelocityCommand(VelocityCommandCommandOnly):
    """mdp.py 的 VelocityCommandCommandOnly._resample_command 里 independent_command_fraction 那一支。
    和 XGO 只差一处：左转、右转两桶的转速下限由配置的 turn_min_fraction 给（XGO 写死上限的 0.4 倍）。"""

    def _resample_command(self, env_ids):
        p = self.cfg.independent_command_fraction
        if p <= 0.0:
            return super()._resample_command(env_ids)   # 官方的抽法
        if p > 1.0 / 7.0:
            raise ValueError("Seven independent command fractions must sum to <= 1")
        if not 0.0 < self.cfg.turn_min_fraction <= 1.0:
            raise ValueError(f"turn_min_fraction 要在 0～1 之间：{self.cfg.turn_min_fraction}")
        UniformVelocityCommand._resample_command(self, env_ids)
        ranges = (self.cfg.ranges.lin_vel_x, self.cfg.ranges.lin_vel_y, self.cfg.ranges.ang_vel_z)
        # 基类按前进台、站立台抽过的也重抽：剩下的混合部分要是三轴各自均匀的。
        for axis, bounds in enumerate(ranges):
            self.vel_command_b[env_ids, axis] = torch.empty(len(env_ids), device=self.device).uniform_(*bounds)
        # 0～5：前、后、左、右、左转、右转；6：站立；7 以上：混合。抽一次，各桶互不重叠。
        bucket = (torch.rand(len(env_ids), device=self.device) / p).long()
        self.vel_command_b[env_ids[bucket < 7]] = 0.0
        for kind in range(6):
            ids = env_ids[bucket == kind]
            axis = kind // 2
            sign = 1.0 if kind % 2 == 0 else -1.0
            maximum = ranges[axis][1] if sign > 0 else -ranges[axis][0]
            if maximum <= 0:
                raise ValueError("Independent commands require signed velocity ranges")
            # 单轴练习不要接近零的指令。XGO 三个轴的下限都是上限的 0.4 倍；偏航那一轴的下限由配置给。
            low = self.cfg.turn_min_fraction if axis == 2 else 0.4
            self.vel_command_b[ids, axis] = sign * torch.empty(len(ids), device=self.device).uniform_(low * maximum, maximum)
        self.is_standing_env[env_ids] = bucket == 6
        self.is_heading_env[env_ids] = False
        self.is_world_env[env_ids] = False
        self.is_forward_env[env_ids] = False
        self.vel_command_w[env_ids] = self.vel_command_b[env_ids]


@dataclasses.dataclass(kw_only=True)
class OxduckVelocityCommandCfg(VelocityCommandCommandOnlyCfg):
    # 站立和六个单轴方向每一桶的比例，其余的三轴一起随机。0 就是官方的抽法。
    independent_command_fraction: float = 0.0
    # 左转、右转两桶的转速下限，占偏航上限的比例。0.4 是 XGO 的抽法。
    turn_min_fraction: float = 0.4

    def build(self, env):
        return OxduckVelocityCommand(self, env)


def _exclude_backlash(value):
    """xgoduck_physics.py。奖励参数里按正则选关节的，都排除回差关节；写全名的不动。"""
    if isinstance(value, SceneEntityCfg):
        if value.name == "robot" and value.joint_names:
            patterns = (value.joint_names,) if isinstance(value.joint_names, str) else value.joint_names
            value.joint_names = tuple(
                p if "_backlash" in p or re.fullmatch(r"[A-Za-z0-9_]+", p) else r"^(?!passive_.*_backlash)" + p.lstrip("^")
                for p in patterns
            )
    elif isinstance(value, dict):
        for child in value.values():
            _exclude_backlash(child)
    elif isinstance(value, (tuple, list)):
        for child in value:
            _exclude_backlash(child)


# ---------- 配置：顺序照 XGO 的 _xgoduck_velocity_cfg，再是 configure_xgoduck_physics ----------

def _set_xgo_task(cfg, play):
    cfg.events["randomize_head_com"].params["asset_cfg"].body_names = HEAD_BODIES
    # 复位时这个范围是加在站姿的躯干位置上的：站姿已经放在站高上，不再加高度。
    cfg.events["reset_base"].params["pose_range"]["z"] = (0.0, 0.0)
    if "push_robot" in cfg.events:
        cfg.events["push_robot"].params["velocity_range"] = {"x": (-0.3, 0.3), "y": (-0.3, 0.3)}
        cfg.events["push_robot"].interval_range_s = (2.0, 5.0)
    actor = cfg.observations["actor"].terms
    for name, n in (("base_ang_vel", 0.06), ("projected_gravity", 0.03), ("joint_pos", 0.01)):
        actor[name].noise.n_min, actor[name].noise.n_max = -n, n

    rewards = cfg.rewards
    rewards["pose"].weight = 1.3 * 0.75
    rewards["track_linear_velocity"].weight = 3.0
    rewards["track_linear_velocity"].params["std"] = 0.22
    rewards["track_angular_velocity"].weight = 3.0
    rewards["track_angular_velocity"].func = track_angular_velocity_split_std
    rewards["track_angular_velocity"].params.update(std=0.48, xy_std=math.sqrt(0.5))
    rewards["foot_swing_height"].weight = -0.25
    rewards["air_time"].func = feet_air_time_centered
    rewards["air_time"].params.update(threshold_min=0.125, threshold_max=0.30, center_bonus=0.5)
    rewards["air_time"].weight = 2.5
    rewards["foot_clearance"].weight = -10.0
    rewards["dof_pos_limits"].func = joint_pos_soft_limit_count
    rewards["dof_pos_limits"].weight = -1.0
    rewards["hip_yaw_home"] = RewardTermCfg(
        func=joint_pos_l1_when_standing, weight=-4.0,
        params={"asset_cfg": SceneEntityCfg("robot", joint_names=("left_hip_yaw", "right_hip_yaw")),
                "command_name": "twist", "linear_threshold": 0.03, "angular_threshold": 1e-6})
    pose = rewards["pose"].params
    for key, yaw_std in (("std_standing", 0.05), ("std_walking", 0.15), ("std_running", 0.25)):
        pose[key] = {**pose[key], r".*hip_yaw.*": yaw_std}
    pose["std_walking"][r".*hip_roll.*"] = math.radians(5.0)
    pose["std_running"][r".*hip_roll.*"] = math.radians(8.0)

    old = cfg.commands["twist"]
    assert type(old) is VelocityCommandCommandOnlyCfg, type(old)
    twist = OxduckVelocityCommandCfg(**{f.name: getattr(old, f.name) for f in dataclasses.fields(old)})
    twist.ranges.ang_vel_z = (-1.5, 1.5)
    cfg.commands["twist"] = twist
    if not play:
        twist.independent_command_fraction = 0.10
        twist.turn_min_fraction = TURN_MIN_FRACTION
        twist.rel_standing_envs = 0.10
        twist.rel_forward_envs = 0.0
        twist.rel_turn_in_place_envs = 0.0
        twist.rel_heading_envs = 0.0
        twist.heading_command = False
        twist.ranges.heading = None
        twist.rel_world_envs = 0.0
        cfg.curriculum.pop("standing_envs", None)
    else:
        cfg.events.pop("push_robot", None)
        cfg.commands["head_pose"].ranges = ((0.0, 0.0),) * 4
        cfg.commands["head_pose"].zero_command_prob = 1.0
        cfg.curriculum.pop("head_pose_range", None)


def _head_command_caps():
    """头部指令每个关节最多给到多少（相对站姿，rad）：站姿到固件窗口边的九成。"""
    stand = MICRODUCK_WALK_ROBOT_CFG.init_state.joint_pos
    caps = []
    for name in HEAD_JOINTS:
        home = stand[rf".*{name}.*"]
        lo, hi = HEAD_LIMITS[name][0] - home, HEAD_LIMITS[name][1] - home
        assert lo < 0 < hi, (name, lo, hi)
        caps.append((HEAD_CMD_MARGIN * lo, HEAD_CMD_MARGIN * hi))
    return caps


def _set_head_command(cfg):
    """头部指令保留（官方、XGO 的实机都在用），范围按我们的实机窗口收：
    官方课程每一档的范围原样用，超出我们够得着的部分截掉。只用在训练配置上，回放时头部指令是 0。"""
    caps = _head_command_caps()

    def clip(ranges):
        return tuple((round(max(lo, c_lo), 4), round(min(hi, c_hi), 4)) for (lo, hi), (c_lo, c_hi) in zip(ranges, caps, strict=True))

    cfg.commands["head_pose"].ranges = clip(cfg.commands["head_pose"].ranges)
    for stage in cfg.curriculum["head_pose_range"].params["range_stages"]:
        stage["ranges"] = clip(stage["ranges"])


def _set_xgo_physics(cfg):
    """物理步、躯干质量随机和官方走路配方本来就相同（5 ms × 4、±5%），不用改。"""
    cfg.events["foot_friction"].params.update(ranges=(0.2, 0.8), distribution="uniform")
    cfg.events["randomize_joint_friction"].params["scale_range"] = (0.9, 1.3)

    servo = lambda: SceneEntityCfg("robot", joint_names=SERVO_JOINTS)   # noqa: E731
    reset = cfg.events["reset_robot_joints"]
    reset.params["asset_cfg"] = servo()
    passive_reset = deepcopy(reset)
    passive_reset.params.update(asset_cfg=SceneEntityCfg("robot", joint_names=(r"^passive_.*",)),
                                position_range=(0.0, 0.0), velocity_range=(0.0, 0.0))
    events = {}
    for name, event in cfg.events.items():   # 回差关节归零紧跟在舵机关节复位后面
        events[name] = event
        if name == "reset_robot_joints" and BACKLASH_DEG > 0:
            events["reset_passive_joints"] = passive_reset
    cfg.events = events
    for name in ("encoder_bias", "randomize_armature"):
        cfg.events[name].params["asset_cfg"] = servo()
    for group in ("actor", "critic"):
        for name in ("joint_pos", "joint_vel"):
            cfg.observations[group].terms[name].params["asset_cfg"] = servo()
    if BACKLASH_DEG > 0:
        make_backlash_variant(cfg, cfg.scene.entities["robot"])   # 观测的关节角、关节速度换成回差之后的
    cfg.rewards["dof_pos_limits"].params["asset_cfg"] = servo()
    for reward in cfg.rewards.values():
        if reward is not None:
            _exclude_backlash(reward.params)


def make_oxduck_walk_env_cfg(play: bool = False):
    cfg = deepcopy(make_microduck_velocity_env_cfg(play=play))   # 官方各任务共用一些嵌套对象，先整份复制再改
    cfg.scene.entities = {"robot": _make_robot()}
    _set_xgo_task(cfg, play)
    if not play:
        _set_head_command(cfg)
    _set_xgo_physics(cfg)
    return cfg


OxduckWalkRlCfg = dataclasses.replace(
    MicroduckRlCfg, logger="tensorboard", experiment_name="oxduck_velocity", run_name="oxduck", upload_model=False)

register_mjlab_task(
    task_id=TASK,
    env_cfg=make_oxduck_walk_env_cfg(),
    play_env_cfg=make_oxduck_walk_env_cfg(play=True),
    rl_cfg=OxduckWalkRlCfg,
    runner_cls=MicroduckOnPolicyRunner,
)
