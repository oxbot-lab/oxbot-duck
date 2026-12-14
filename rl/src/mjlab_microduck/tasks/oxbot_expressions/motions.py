"""Oxbot Duck reference trajectories adapted from Pollen Robotics expressive-motions (4dd6989)."""
from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch

REF_CHANNELS = ("roll", "pitch", "yaw", "dz", "neck_pitch", "head_pitch", "head_yaw", "head_roll")
CH = {n: i for i, n in enumerate(REF_CHANNELS)}
# Settled Duck V1 trunk height above the mean sole site, in metres.
STAND_HEIGHT = 0.1148


@dataclass(frozen=True)
class Comp:
    ch: str
    amp: float
    env: tuple            # (t0, t1, t2, t3) seconds
    freq: float = 0.0     # Hz; 0 = static offset
    ph: float = 0.0       # oscillation phase at t0 (rad)


@dataclass(frozen=True)
class Motion:
    name: str
    period: float                       # T (s)
    comps: tuple
    note: str = ""
    settle_from: float = 0.88           # φ from which the legs are pulled back to HOME


def _E(t: torch.Tensor, t0, t1, t2, t3) -> torch.Tensor:
    up = 0.5 - 0.5 * torch.cos(math.pi * torch.clamp((t - t0) / max(t1 - t0, 1e-6), 0.0, 1.0))
    dn = 0.5 + 0.5 * torch.cos(math.pi * torch.clamp((t - t2) / max(t3 - t2, 1e-6), 0.0, 1.0))
    return up * dn


def reference(motion: Motion, phi: torch.Tensor) -> torch.Tensor:
    """(N,) phase -> (N, 8) reference offsets in REF_CHANNELS order."""
    if isinstance(motion, DataMotion):
        return _data_interp(motion, phi, 0)
    t = phi * motion.period
    out = torch.zeros(phi.shape[0], len(REF_CHANNELS), device=phi.device, dtype=phi.dtype)
    for c in motion.comps:
        e = _E(t, *c.env)
        w = 1.0 if c.freq == 0.0 else torch.sin(2 * math.pi * c.freq * (t - c.env[0]) + c.ph)
        out[:, CH[c.ch]] += c.amp * e * w
    return out


PI2 = math.pi / 2

PROUD = Motion("Proud", 3.0, (
    Comp("pitch", -0.14, (0.15, 0.85, 2.00, 2.55)),
    Comp("pitch", 0.04, (1.95, 2.10, 2.10, 2.35)),            # settle: a small forward dip as the chest comes down
    Comp("dz", 0.002, (0.15, 0.85, 2.00, 2.55)),
    Comp("neck_pitch", 0.12, (0.15, 0.85, 2.00, 2.55)),  # Duck V1 neck amplitude
    Comp("head_pitch", -0.30, (0.25, 0.95, 2.00, 2.55)),
    Comp("head_pitch", 0.08, (1.95, 2.10, 2.10, 2.40)),       # settle nod
), note="chest out, head high, chin up; hold; small settle")

SASSY_R2 = Motion("Sassy", 3.5, (
    Comp("pitch", 0.08, (0.10, 0.45, 2.15, 2.45)),
    Comp("pitch", -0.05, (2.30, 2.50, 2.75, 3.00)),
    Comp("dz", -0.006, (0.10, 0.45, 2.15, 2.45)),
    Comp("yaw", 0.22, (0.30, 0.65, 1.95, 2.30), freq=2.0),      # 2 Hz: 4 swings of the tail
    Comp("roll", 0.07, (0.30, 0.65, 1.95, 2.30), freq=2.0),     # in phase with the yaw
    Comp("head_yaw", 0.6, (0.10, 0.50, 2.70, 3.00)),
    Comp("head_roll", 0.3, (0.10, 0.50, 2.70, 3.00)),
    Comp("head_pitch", -0.25, (2.25, 2.50, 2.75, 3.00)),
    Comp("neck_pitch", 0.12, (2.25, 2.50, 2.75, 3.00)),
), note="r2: booty wiggle 2.0 Hz (yaw ±0.22 + roll ±0.07 in phase) over a bow, head over the left shoulder; chin-up hold",
   settle_from=0.88)

PROUD_R2 = Motion("Proud", 3.0, PROUD.comps, note="r2: " + PROUD.note, settle_from=0.88)   # ends at φ 0.85 already

SHY_R2 = Motion("Shy", 3.5, (
    Comp("dz", -0.008, (0.15, 0.80, 2.55, 3.00)),
    Comp("pitch", 0.07, (0.15, 0.80, 2.55, 3.00)),
    Comp("yaw", 0.15, (0.50, 0.90, 2.25, 2.75), freq=0.8),
    Comp("head_pitch", 0.30, (0.15, 0.80, 2.55, 3.00)),
    Comp("neck_pitch", -0.10, (0.15, 0.80, 2.55, 3.00)),
    Comp("head_yaw", -0.50, (0.20, 0.90, 2.55, 3.00)),
    Comp("head_roll", 0.15, (0.20, 0.90, 2.55, 3.00)),
), note="r2: crouch, hunch, slow 0.8 Hz twist, head down and turned away; ends at φ 0.86", settle_from=0.88)

EXCITED_R2 = Motion("Excited", 3.0, (
    Comp("dz", -0.007, (0.15, 0.45, 2.15, 2.55)),
    Comp("dz", 0.007, (0.15, 0.45, 2.15, 2.55), freq=2.5, ph=PI2),    # -0.007 + 0.007 cos: 0 .. -14 mm, 6 bounces
    Comp("head_pitch", -0.10, (0.15, 0.45, 2.15, 2.55)),
    Comp("head_pitch", 0.10, (0.15, 0.45, 2.15, 2.55), freq=2.5, ph=-PI2),
    Comp("neck_pitch", 0.10, (0.15, 0.45, 2.15, 2.55)),
), note="r2: 2.5 Hz squats 0..-14 mm (height-rate tracked), head bobbing in sync, looking up", settle_from=0.88)

GIGGLE_R2 = Motion("Giggle", 2.5, (
    Comp("pitch", -0.05, (0.10, 0.40, 1.70, 2.00)),
    Comp("roll", 0.08, (0.25, 0.45, 1.55, 1.85), freq=4.0),            # the shake: ±0.08 rad at 4 Hz
    Comp("head_pitch", -0.25, (0.10, 0.40, 1.75, 2.05)),
    Comp("head_pitch", 0.06, (0.25, 0.45, 1.55, 1.85), freq=4.0),
    Comp("neck_pitch", 0.15, (0.10, 0.40, 1.75, 2.05)),
), note="r2: 4 Hz roll shake ±0.08 (roll-rate tracked), leaning back, head tossed back", settle_from=0.88)

HMPH_R2 = Motion("Hmph", 3.5, (
    Comp("yaw", -math.radians(18.0), (0.15, 0.55, 2.40, 3.00)),       # -18°: off the hip-yaw stops
    Comp("roll", -0.04, (0.15, 0.55, 2.40, 3.00)),
    Comp("pitch", -0.05, (0.15, 0.55, 2.40, 3.00)),
    Comp("head_yaw", -0.50, (0.20, 0.55, 2.40, 3.00)),
    Comp("head_pitch", -0.25, (0.20, 0.55, 2.40, 3.00)),
    Comp("head_pitch", -0.10, (0.95, 1.10, 1.10, 1.40)),
    Comp("neck_pitch", 0.15, (0.20, 0.55, 2.40, 3.00)),
    Comp("head_roll", -0.15, (0.20, 0.55, 2.40, 3.00)),
), note="r2: trunk turned away -18° on planted feet, nose up, chin flick, back", settle_from=0.88)

TRUNK_CHANNELS = ("roll", "pitch", "yaw", "dz")

def reference_rate(motion: Motion, phi: torch.Tensor, h: float = 0.002) -> torch.Tensor:
    """(N,) phase -> (N, 8) time derivative of the reference (units / s), central difference over ±h seconds
    (a data motion interpolates its stored analytic rates)."""
    if isinstance(motion, DataMotion):
        return _data_interp(motion, phi, 1)
    dphi = h / motion.period
    return (reference(motion, phi + dphi) - reference(motion, phi - dphi)) / (2.0 * h)


def osc_channels(motion: Motion) -> tuple:
    """Trunk channels with an oscillating component (velocity-tracked in round 2; a data motion lists them)."""
    if isinstance(motion, DataMotion):
        return motion.rate_channels
    return tuple(ch for ch in TRUNK_CHANNELS if any(c.ch == ch and c.freq > 0.0 for c in motion.comps))


def peak_rate(motion: Motion, ch: str, n: int = 4001) -> float:
    phi = torch.linspace(0.0, 1.0, n, dtype=torch.float64)
    return float(reference_rate(motion, phi)[:, CH[ch]].abs().max())


# ── Data-driven motions (2026-10-29, notes/dodge): a 50 Hz table instead of envelopes ──────────────────────────────
# The dodge dance "Tremendous" (combo A, 110 BPM, 32 beats + tail, T = the music excerpt, 18.25 s) re-solved with
# BOTH FEET PLANTED on the stand footprint (notes/dodge/tools/planted_ref.py): every key pose keeps its trunk lean
# direction, face direction and head offset as far as a static CoM >= 10 mm inside the soles and the joint ranges
# allow; min-jerk snaps that arrive ON the beat; back to the stand (value and rate 0) before settle_from.
# File columns: t, the 8 REF_CHANNELS, then their analytic time derivatives d_<ch> (per s). Kept OUT of ALL_MOTIONS
# (its amplitudes exceed the small-motion test bounds); get_motion() finds it by key.
MOTION_DATA = Path(__file__).parent / "motion_data"


@dataclass(frozen=True)
class DataMotion:
    name: str
    period: float                       # T (s) = the table's duration (music excerpt)
    file: str                           # CSV in motion_data/
    trunk_scale: float = 1.0            # scales roll / pitch / yaw / dz (head channels untouched)
    note: str = ""
    settle_from: float = 0.982          # φ from which the legs are pulled back to HOME (stand reached at 17.80 s = φ 0.975)
    settle_ramp: float = 0.01           # φ width of the settle gate (0.18 s at 18.25 s)
    rate_channels: tuple = ("roll", "pitch", "dz")   # trunk channels velocity-tracked
    comps: tuple = ()                   # no envelope components
    overspeed: float = 5.0              # joint_overspeed threshold (rad/s)


_DATA_CACHE: dict = {}


def _data_table(motion: DataMotion, device, dtype):
    """(dt, values (n, 8), rates (n, 8)) on device, trunk channels scaled."""
    key = (motion.file, motion.trunk_scale, str(device), dtype)
    if key not in _DATA_CACHE:
        a = np.loadtxt(MOTION_DATA / motion.file, delimiter=",", comments="#")
        s = np.ones(len(REF_CHANNELS))
        s[[CH[c] for c in TRUNK_CHANNELS]] = motion.trunk_scale
        _DATA_CACHE[key] = (float(a[1, 0] - a[0, 0]),
                            torch.as_tensor(a[:, 1:9] * s, device=device, dtype=dtype),
                            torch.as_tensor(a[:, 9:17] * s, device=device, dtype=dtype))
    return _DATA_CACHE[key]


def _data_interp(motion: DataMotion, phi: torch.Tensor, which: int) -> torch.Tensor:
    dt, *tabs = _data_table(motion, phi.device, phi.dtype)
    tab = tabs[which]
    x = torch.clamp(phi * motion.period / dt, 0.0, tab.shape[0] - 1.0)
    i0 = torch.clamp(x.floor().long(), max=tab.shape[0] - 2)
    w = (x - i0.to(x.dtype)).unsqueeze(-1)
    return tab[i0] * (1.0 - w) + tab[i0 + 1] * w



MOTIONS = {
    "Excited-R2": EXCITED_R2,
    "Shy-R2": SHY_R2,
    "Giggle-R2": GIGGLE_R2,
    "Sassy-R2": SASSY_R2,
    "ProudNeck12-R2": PROUD_R2,
    "Hmph-R2": HMPH_R2,
    "Tremendous-70": DataMotion("Tremendous", 18.25, "tremendous_planted.csv", trunk_scale=0.7),
}


def get_motion(name: str) -> Motion | DataMotion:
    return MOTIONS[name]
