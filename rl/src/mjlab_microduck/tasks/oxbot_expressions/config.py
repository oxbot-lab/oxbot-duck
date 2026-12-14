"""Phase-conditioned PPO for HD1910 Oxbot Duck, ported from Pollen Robotics expressive-motions 4dd6989."""
import math
from copy import deepcopy
from dataclasses import replace
from functools import lru_cache

import numpy as np

import mujoco
from mjlab.envs import ManagerBasedRlEnvCfg
from mjlab.envs.mdp.actions import JointPositionActionCfg
from mjlab.managers import ObservationTermCfg, RewardTermCfg, TerminationTermCfg
from mjlab.managers.scene_entity_config import SceneEntityCfg
from mjlab.rl import RslRlModelCfg, RslRlOnPolicyRunnerCfg
from mjlab.tasks.velocity import mdp

from mjlab.utils.noise import UniformNoiseCfg
from mjlab.utils.spec_config import CollisionCfg
from mjlab_microduck.robot.microduck_constants import MICRODUCK_GROUND_PICK_ROBOT_CFG
from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON, MODEL_DIR
from . import mdp as expressive_mdp
from .motions import DataMotion, get_motion, osc_channels, peak_rate
from mjlab_microduck.tasks.microduck_ground_pick_env_cfg import make_microduck_ground_pick_env_cfg
from mjlab_microduck.tasks.symmetry import PpoWithSymmetryCfg

SERVO_JOINTS = ("left_hip_yaw", "left_hip_roll", "left_hip_pitch", "left_knee", "left_ankle",
                "neck_pitch", "head_pitch", "head_yaw", "head_roll",
                "right_hip_yaw", "right_hip_roll", "right_hip_pitch", "right_knee", "right_ankle")

FOOT_FRICTION = (1.0, 2.0)
RESET_JOINT_NOISE = 0.08          # Start near the stance handed over by the walking policy.
TARGET_CLIP_MARGIN = 0.10
ACTION_OVERRUN_WEIGHT = -10.0
FALL_ANGLE_DEG = 60.0

# Tracking (positive). std ≈ the error still worth paying for.
W_TRACK_ROLL, STD_ROLL = 2.5, 0.04
W_TRACK_PITCH, STD_PITCH = 2.5, 0.05
W_TRACK_YAW, STD_YAW = 3.0, 0.08
W_TRACK_HEIGHT, STD_HEIGHT = 2.0, 0.004
W_TRACK_HEAD, STD_HEAD = 3.0, 0.12
W_SETTLE_LEGS = 4.0
# Feet planted (costs, negative weights).
W_FEET_DRIFT = -40.0      # per m of summed horizontal drift (1 cm on both feet: -0.8 / step)
W_FEET_LIFT = -100.0      # per m above the start height + 3 mm
W_FOOT_SLIP = -2.0        # per m/s of summed foot speed

# Round-two tracking parameters.
W_OSC_BOOST = 1.6         # position-tracking weight multiplier on the oscillating trunk channels
W_TRACK_RATE = 3.0        # velocity tracking of each oscillating trunk channel (rate vs d/dt of the reference)
RATE_STD_FRAC = 0.35      # rate kernel std = this x the channel's peak reference rate (floored below)
RATE_STD_MIN = {"roll": 0.15, "pitch": 0.15, "yaw": 0.15, "dz": 0.01}
W_TRACK_HEAD_WIDE, STD_HEAD_WIDE = 1.5, 0.4   # gradient at a 1.5 rad head error (r1's 0.12 kernel had none)
W_NECK_DEV, NECK_DEV_FREE = -5.0, 0.3         # per rad of |neck - reference| beyond 0.3 rad
W_JOINT_LIMIT, JOINT_LIMIT_MARGIN = 2.0, 0.05 # self-negating: -(intrusion into the last 0.05 rad / 0.05)^2 per joint
W_SETTLE_STILL = -0.05    # per (rad/s)^2 of summed servo speed after settle_from (still robot at the hand-back)
RATE_NAMES = {"roll": "track_roll", "pitch": "track_pitch", "yaw": "track_yaw", "dz": "track_height"}
# Data motions (the dodge dance, 2026-10-29): round 2 terms + a wide trunk kernel (the trunk swings ±13° on every beat,
# the narrow 0.04 / 0.05 rad kernels alone give no gradient while the policy is far off).
W_TRACK_TRUNK_WIDE, STD_TRUNK_WIDE = 1.5, 0.15
DATA_MAX_ITERATIONS = 7000      # 18.25 s episodes (912 steps): longer than the envelope-based motions
# Data motions: the upstream runs parked head_pitch 2.3 rad off (chin down in both
# sky poses) and never leaned right (roll -2..-5° where the reference asks +9.5..+13°). Far off, the Gaussian kernels
# give no gradient, so the head joints and the trunk roll get neck_dev's linear cost (per rad beyond a free band).
W_HEAD_DEV, HEAD_DEV_FREE = -5.0, 0.25            # head_pitch + head_yaw (also stops the -146° yaw at the end)
W_HEAD_ROLL_DEV, HEAD_ROLL_DEV_FREE = -5.0, 0.15  # head_roll (range ±0.44, reference ±0.35)
W_TRUNK_ROLL_DEV, TRUNK_ROLL_DEV_FREE = -10.0, 0.05   # trunk roll: ~3° free, errors are ~5x smaller than the head's


def _get_spec():
    spec = mujoco.MjSpec.from_file(str(MODEL_DIR / "robot.xml"))
    site = spec.site("mouth_tip")
    forward = np.zeros(3)
    mujoco.mju_rotVecQuat(forward, np.array([0.015, 0.0, 0.0]), site.quat)
    site.pos = site.pos + forward
    return spec


def _wide_yaw_spec():
    spec = _get_spec()
    spec.joint("left_hip_yaw").range = np.radians((-25, 30))
    spec.joint("right_hip_yaw").range = np.radians((-30, 25))
    return spec


@lru_cache(maxsize=2)
def _joint_limits(spec_fn):
    # MjSpec already exposes ranges in radians. Keep firmware action order explicit.
    spec = spec_fn()
    joints = [j for j in spec.joints if j.type == mujoco.mjtJoint.mjJNT_HINGE]
    if tuple(j.name for j in joints) != SERVO_JOINTS:
        raise ValueError("Oxbot expressive policies require the Duck V1 14-servo policy joint order")
    return {j.name: tuple(float(v) for v in j.range) for j in joints}


def _robot_cfg(spec_fn):
    base = MICRODUCK_GROUND_PICK_ROBOT_CFG
    actuators = tuple(
        replace(a, motor_name=None, model=None, per_joint_motors=(), json_path=str(ACTUATOR_JSON),
                kp_fw=5.0, vin_range=(7.4, 8.0), vin_min=7.0, delay_min_lag=1, delay_max_lag=1)
        for a in base.articulation.actuators
    )
    hip = math.radians(28)
    joint_pos = dict(base.init_state.joint_pos)
    for side, sign in (("left", -1), ("right", 1)):
        for joint, angle in (("hip_pitch", hip), ("knee", 0.0049), ("ankle", -(hip - 0.0049))):
            joint_pos[rf".*{side}_{joint}.*"] = sign * angle

    collisions = CollisionCfg(
        geom_names_expr=(".*_collision",),
        contype={r"^(trunk_collision|head_collision)$": 3, ".*_collision": 1},
        conaffinity={r"^(trunk_collision|head_collision)$": 2, ".*_collision": 0},
        condim={r"^(left|right)_foot_collision$": 3, ".*_collision": 1},
        priority={r"^(left|right)_foot_collision$": 1},
        friction={r"^(left|right)_foot_collision$": (1.0,)},
    )
    return replace(base, spec_fn=spec_fn, collisions=(collisions,),
                   init_state=replace(base.init_state, joint_pos=joint_pos),
                   articulation=replace(base.articulation, actuators=actuators))


def make_expressive_env_cfg(motion: str, play: bool = False) -> ManagerBasedRlEnvCfg:
    mo = get_motion(motion)
    cfg = deepcopy(make_microduck_ground_pick_env_cfg(play=play, rough=False))
    spec_fn = _wide_yaw_spec if motion in ("Hmph-R2", "Sassy-R2") else _get_spec
    cfg.scene.entities = {"robot": _robot_cfg(spec_fn)}
    cfg.sim.mujoco.timestep, cfg.decimation = 0.004, 5
    cfg.events.pop("randomize_mass_inertia", None)
    head = cfg.events["randomize_head_com"].params
    head["asset_cfg"] = replace(
        head["asset_cfg"], body_names=tuple(b for b in head["asset_cfg"].body_names if b != "bearing_roll")
    )
    cfg.events["reset_base"].params["pose_range"]["z"] = (0.110, 0.120)
    actor = cfg.observations["actor"].terms
    ang_noise, gravity_noise = math.radians(5), math.sin(math.radians(2))
    actor["base_ang_vel"].noise = UniformNoiseCfg(n_min=-ang_noise, n_max=ang_noise)
    actor["projected_gravity"].noise = UniformNoiseCfg(n_min=-gravity_noise, n_max=gravity_noise)
    # ── One motion per episode, from φ = 0 (standing) ──────────────────────────
    cfg.episode_length_s = mo.period
    cfg.commands["twist"].randomize_phase = False
    cfg.commands["twist"].period = mo.period

    # ── Friction realism: grippy feet + sticky contacts ────────────────────────
    cfg.sim.mujoco.cone = "elliptic"
    cfg.sim.mujoco.impratio = 10.0
    cfg.events["foot_friction"].params["ranges"] = FOOT_FRICTION

    # ── Drop the ground-pick task terms ────────────────────────────────────────
    for name in ("mouth_ground_proximity", "mouth_perpendicular_to_ground", "ground_pick_return_pose_legs",
                 "ground_pick_return_pose_neck", "return_upright", "neck_vel_descent", "mouth_payload_force",
                 "upright"):
        cfg.rewards.pop(name, None)
    cfg.events.pop("sample_mouth_payload", None)
    cfg.events["reset_robot_joints"].params["position_range"] = (-RESET_JOINT_NOISE, RESET_JOINT_NOISE)

    # ── Reference tracking ─────────────────────────────────────────────────────
    def track(chs, w, std):
        return RewardTermCfg(func=expressive_mdp.ex_track, weight=w,
                             params={"motion": motion, "channels": chs, "std": std, "command_name": "twist"})

    cfg.rewards["track_roll"] = track(("roll",), W_TRACK_ROLL, STD_ROLL)
    cfg.rewards["track_pitch"] = track(("pitch",), W_TRACK_PITCH, STD_PITCH)
    cfg.rewards["track_yaw"] = track(("yaw",), W_TRACK_YAW, STD_YAW)
    cfg.rewards["track_height"] = track(("dz",), W_TRACK_HEIGHT, STD_HEIGHT)
    cfg.rewards["track_head"] = track(("neck_pitch", "head_pitch", "head_yaw", "head_roll"), W_TRACK_HEAD, STD_HEAD)
    cfg.rewards["settle_legs"] = RewardTermCfg(
        func=expressive_mdp.ex_settle_legs, weight=W_SETTLE_LEGS,
        params={"settle_from": mo.settle_from, "command_name": "twist", **_ramp(mo)},
    )

    # ── Feet planted (feet_grounded / feet_flat come from the ground pick) ─────
    cfg.rewards["feet_drift"] = RewardTermCfg(func=expressive_mdp.ex_feet_drift, weight=W_FEET_DRIFT)
    cfg.rewards["feet_lift"] = RewardTermCfg(func=expressive_mdp.ex_feet_lift, weight=W_FEET_LIFT)
    cfg.rewards["foot_slip"] = RewardTermCfg(func=expressive_mdp.ex_foot_slip, weight=W_FOOT_SLIP)

    # ── Regularisers: motion-blockers low (the trunk is MEANT to rotate) ───────
    cfg.rewards["body_ang_vel"].weight = -0.02
    cfg.rewards["angular_momentum"].weight = -0.01
    cfg.rewards["joint_overspeed"] = RewardTermCfg(
        func=expressive_mdp.joint_overspeed_penalty, weight=0.15, params={"threshold": getattr(mo, "overspeed", 5.0)},
    )
    jp = cfg.actions["joint_pos"]
    assert isinstance(jp, JointPositionActionCfg)
    limits = _joint_limits(spec_fn)
    jp.clip = {jn: (lo - TARGET_CLIP_MARGIN, hi + TARGET_CLIP_MARGIN) for jn, (lo, hi) in limits.items()}
    cfg.rewards["action_overrun"] = RewardTermCfg(
        func=expressive_mdp.action_target_overrun_l1, weight=ACTION_OVERRUN_WEIGHT,
        params={"limits": [list(v) for v in limits.values()]},
    )
    cfg.curriculum["action_rate_weight"].params["weight_stages"] = [
        {"step": 0, "weight": -0.5},
        {"step": 500 * 24, "weight": -1.0},
        {"step": 1000 * 24, "weight": -1.5},
    ]

    # ── Critic: the reference, the errors, the feet offsets (actor stays 61-D) ─
    critic = cfg.observations["critic"].terms
    critic["ex_reference"] = ObservationTermCfg(func=expressive_mdp.ex_reference_obs, params={"motion": motion})
    critic["ex_error"] = ObservationTermCfg(func=expressive_mdp.ex_error_obs, params={"motion": motion})
    critic["ex_feet_offset"] = ObservationTermCfg(func=expressive_mdp.ex_feet_offset_obs)

    _add_round2_terms(cfg, motion, mo)
    if isinstance(mo, DataMotion):
        cfg.rewards["track_trunk_wide"] = RewardTermCfg(
            func=expressive_mdp.ex_track, weight=W_TRACK_TRUNK_WIDE,
            params={"motion": motion, "channels": ("roll", "pitch"),
                    "std": STD_TRUNK_WIDE, "command_name": "twist"},
        )
        devs = [("head_dev", W_HEAD_DEV, ("head_pitch", "head_yaw"), HEAD_DEV_FREE),
                ("head_roll_dev", W_HEAD_ROLL_DEV, ("head_roll",), HEAD_ROLL_DEV_FREE),
                ("trunk_roll_dev", W_TRUNK_ROLL_DEV, ("roll",), TRUNK_ROLL_DEV_FREE)]
        for name, w, chs, free in devs:
            cfg.rewards[name] = RewardTermCfg(
                func=expressive_mdp.ex_head_dev_cost, weight=w,
                params={"motion": motion, "channels": chs, "free": free, "command_name": "twist"},
            )

    # ── A fall ends the episode ────────────────────────────────────────────────
    cfg.terminations["fell_over"] = TerminationTermCfg(
        func=mdp.bad_orientation, params={"limit_angle": math.radians(FALL_ANGLE_DEG)}, time_out=False,
    )
    return cfg


def _add_round2_terms(cfg: ManagerBasedRlEnvCfg, motion: str, mo) -> None:
    """Round 2: oscillations tracked in velocity too (and weighted up), a wide head kernel + neck-dive cost, joints
    kept off their stops, a still robot at the hand-back."""
    for ch in osc_channels(mo):
        cfg.rewards[RATE_NAMES[ch]].weight *= W_OSC_BOOST
        std = max(RATE_STD_FRAC * peak_rate(mo, ch), RATE_STD_MIN[ch])
        cfg.rewards[f"{RATE_NAMES[ch]}_rate"] = RewardTermCfg(
            func=expressive_mdp.ex_track_rate, weight=W_TRACK_RATE,
            params={"motion": motion, "channel": ch, "std": std, "command_name": "twist"},
        )
    cfg.rewards["track_head_wide"] = RewardTermCfg(
        func=expressive_mdp.ex_track, weight=W_TRACK_HEAD_WIDE,
        params={"motion": motion, "channels": ("neck_pitch", "head_pitch", "head_yaw", "head_roll"),
                "std": STD_HEAD_WIDE, "command_name": "twist"},
    )
    cfg.rewards["neck_dev"] = RewardTermCfg(
        func=expressive_mdp.ex_head_dev_cost, weight=W_NECK_DEV,
        params={"motion": motion, "channels": ("neck_pitch",), "free": NECK_DEV_FREE, "command_name": "twist"},
    )
    cfg.rewards["joint_limit_proximity"] = RewardTermCfg(
        func=expressive_mdp.joint_limit_proximity_penalty, weight=W_JOINT_LIMIT,
        params={"margin": JOINT_LIMIT_MARGIN, "asset_cfg": SceneEntityCfg("robot", joint_names=SERVO_JOINTS)},
    )
    cfg.rewards["settle_still"] = RewardTermCfg(
        func=expressive_mdp.ex_settle_still, weight=W_SETTLE_STILL,
        params={"settle_from": mo.settle_from, "command_name": "twist", **_ramp(mo)},
    )


def _ramp(mo) -> dict:
    """A data motion is 18 s long: its settle gate ramps over settle_ramp (φ) instead of the default 0.04."""
    return {"ramp": mo.settle_ramp} if isinstance(mo, DataMotion) else {}


def make_expressive_rl_cfg(motion: str) -> RslRlOnPolicyRunnerCfg:
    name = f"expressive_{motion.lower().replace('-', '_')}"
    iters = DATA_MAX_ITERATIONS if isinstance(get_motion(motion), DataMotion) else 3000
    return RslRlOnPolicyRunnerCfg(
        actor=RslRlModelCfg(
            hidden_dims=(512, 256, 128), activation="elu", obs_normalization=True,
            distribution_cfg={"class_name": "GaussianDistribution", "init_std": 1.0, "std_type": "scalar"},
        ),
        critic=RslRlModelCfg(hidden_dims=(512, 256, 128), activation="elu", obs_normalization=True),
        algorithm=PpoWithSymmetryCfg(
            value_loss_coef=1.0, use_clipped_value_loss=True, clip_param=0.2, entropy_coef=0.01,
            num_learning_epochs=5, num_mini_batches=4, learning_rate=1.0e-3, schedule="adaptive",
            gamma=0.99, lam=0.95, desired_kl=0.01, max_grad_norm=1.0, symmetry_cfg=None,
        ),
        wandb_project="mjlab_microduck",
        experiment_name=name,
        run_name=name,
        save_interval=250,
        num_steps_per_env=24,
        max_iterations=iters,
    )
