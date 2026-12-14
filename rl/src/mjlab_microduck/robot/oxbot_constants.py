"""Packaged Oxbot model, or a matching local CAD-derived MJCF export."""
import os
from pathlib import Path

_ROBOT = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("OXBOT_V2_MODEL_DIR", _ROBOT / "oxbot_v2"))
V1_MODEL_DIR = Path(os.environ.get("OXBOT_V1_MODEL_DIR", _ROBOT / "oxbot_v1"))
ACTUATOR_JSON = _ROBOT.parent / "actuator" / "hd1910_m6.json"

# Limits measured on the second robot (2026-11-17), in model radians.
HEAD_LIMITS = {
    "neck_pitch": (-2.269312, 0.474116),
    "head_pitch": (-1.600333, 1.600333),
    "head_yaw": (-1.463775, 1.374782),
    "head_roll": (-0.240894, 0.239359),
}
