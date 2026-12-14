"""Unit tests for `CuePool` round-robin selection and `CueFollower` state tracking."""
from __future__ import annotations

from pathlib import Path
import random
import sys

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from oxduck_radxa.audio import CueFollower, CuePool  # noqa: E402


def test_cue_pool_never_repeats_within_round_or_across_boundary():
    pool = CuePool([38, 43, 29], rng=random.Random(7))
    prev = None
    for round_idx in range(8):
        seen = []
        for _ in range(3):
            t = pool.draw()
            assert t != prev, f"back-to-back duplicate at round {round_idx}"
            seen.append(t)
            prev = t
        assert set(seen) == {38, 43, 29}


def _status(
    state: int = 1,
    *,
    slot: int = 0,
    stop: int = 0,
    cmd: tuple[float, float, float] = (0.0, 0.0, 0.0),
    mouth_deg: float = 0.0,
    rc_valid: bool = True,
) -> dict:
    return {
        "state": state,
        "action_slot": slot,
        "last_stop": stop,
        "cmd": list(cmd),
        "mouth_deg": mouth_deg,
        "rc_valid": rc_valid,
    }


def test_cue_follower_action_walk_and_fault_lifecycle():
    played: list[int] = []
    stopped: list[bool] = []
    follower = CueFollower(
        play_callback=played.append,
        stop_callback=lambda: stopped.append(True),
        rng=random.Random(42),
    )
    follower.configure_from_models(
        {
            1: {"name": "pick ox1120_7500", "command": 2, "mouth_steps": 80},
            4: {"name": "sit ox1119_4999", "command": 3, "mouth_steps": 0},
        }
    )

    # Initial limp snapshot primes state without firing
    assert follower.update(_status(1), now=0.0) == 0

    # RC disconnect / reconnect while limp
    assert follower.update(_status(1, rc_valid=False), now=0.5) == 8
    assert follower.update(_status(1, rc_valid=True), now=1.0) == 7

    # Stand up -> CUE_STAND [28, 42, 34]
    trk = follower.update(_status(2), now=2.0)
    assert trk in {28, 42, 34}

    # Enter walking idle -> silent until first velocity command
    assert follower.update(_status(3), now=5.0) == 0
    trk = follower.update(_status(3, cmd=(0.12, 0.0, 0.0)), now=5.1)
    assert trk in {88, 40, 31}

    # Start ground-pick action in slot 1 -> pickStart [38, 43, 29]
    trk = follower.update(_status(5, slot=1), now=10.0)
    assert trk in {38, 43, 29}
    # Before 80 steps (1.60 s), beak still open -> no mouth-close cue yet
    assert follower.update(_status(5, slot=1), now=11.0) == 0
    # At 1.62 s, beak closes -> pick mouth cue [26, 48, 25]
    trk = follower.update(_status(5, slot=1), now=11.62)
    assert trk in {26, 48, 25}
    # Return to walking -> pickEnd [24, 39, 30]
    trk = follower.update(_status(3), now=13.6)
    assert trk in {24, 39, 30}

    # Hold action (sit-stand in slot 4): cmd[0]=1 -> hold [17, 22, 19]; cmd[0]=0 -> release [27, 37, 35]
    trk = follower.update(_status(5, slot=4, cmd=(1.0, 0.0, 0.0)), now=15.0)
    assert trk in {17, 22, 19}
    trk = follower.update(_status(5, slot=4, cmd=(0.0, 0.0, 0.0)), now=17.0)
    assert trk in {27, 37, 35}

    # Undervoltage fault stop -> track 1
    assert follower.update(_status(4, stop=18), now=20.0) == 1
