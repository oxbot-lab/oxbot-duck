"""Byte-for-byte parity tests between `oxduck_radxa` and FLOW AIO45 C firmware vectors."""
from __future__ import annotations

import json
import math
from pathlib import Path
import sys
import time

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from oxduck_radxa.aio45 import Aio45Client, DriveSession  # noqa: E402
from oxduck_radxa.audio import PRESET_ACTION_CUES  # noqa: E402
from oxduck_radxa.protocol import (  # noqa: E402
    AUX_ROLES,
    COMMANDS,
    DRIVE,
    FrameDecoder,
    OK,
    STATES,
    STOPS,
    WHY,
    decode_aux_port,
    decode_cues,
    decode_info,
    decode_model_info,
    decode_status,
    encode_drive,
    encode_frame,
    status_of,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
VECTORS_FILE = REPO_ROOT / "dashboard" / "test" / "fixtures" / "duck-onboard-vectors.json"
FACTORY_BANK_FILE = REPO_ROOT / "firmware" / "sounds" / "factory-v1.json"


def _load_vectors() -> dict:
    return json.loads(VECTORS_FILE.read_text(encoding="utf-8"))


def test_command_state_stop_and_reason_tables_match_firmware():
    v = _load_vectors()
    assert {item["name"]: item["opcode"] for item in v["commands"]} == COMMANDS
    assert set(STATES.keys()) == {item["state"] for item in v["states"]}
    assert set(STOPS.keys()) == {item["stop"] for item in v["stops"]}
    for item in v["reasons"]:
        why = item["why"]
        assert why in WHY
        assert WHY[why][0] == item["name"]
        assert status_of(why) == item["status"]


def test_frame_encoding_and_noisy_stream_decoding():
    v = _load_vectors()
    dec = FrameDecoder()
    for item in v["frames"]:
        payload = bytes.fromhex(item["payload"])
        wire = encode_frame(item["opcode"], item["seq"], payload)
        assert wire.hex() == item["frame"]
        # Feed leading line noise + split boundary right across 'O' / 'X'
        dec.feed(b"\xff\x00O")
        dec.feed(wire[:1])
        assert dec.pop() is None
        dec.feed(wire[1:])
        frame = dec.pop()
        assert frame is not None
        assert (frame.opcode, frame.seq, frame.payload) == (item["opcode"], item["seq"], payload)


def test_info_status_model_aux_and_cues_vectors():
    v = _load_vectors()
    for item in v["info"]:
        got = decode_info(bytes.fromhex(item["bytes"]))
        exp = item["decoded"]
        assert got.firmware == exp["firmware"]
        assert got.commit == exp["commit"]
        assert got.dirty == exp["dirty"]
        assert got.serial == exp["serial"]
        assert got.board == exp["board"]
        assert got.reset_flags == exp["reset_flags"]
        assert got.commands == {int(k): val for k, val in exp["commands"].items()}

    for section in ("status", "drive"):
        for item in v[section]:
            got = decode_status(bytes.fromhex(item["bytes"]))
            exp = item["decoded"]
            for key in (
                "version",
                "state",
                "last_stop",
                "ready",
                "rc_valid",
                "switch_on",
                "imu_valid",
                "bus_user",
                "action_slot",
                "model_status",
                "position",
                "now_ms",
                "rc_age_ms",
                "battery_mv",
            ):
                assert got[key] == exp[key], (section, key)
            assert math.isclose(got["mouth_deg"], exp["mouth_deg"], rel_tol=1e-6, abs_tol=1e-6)
            if exp["tilt_deg"] is None:
                assert got["tilt_deg"] is None
            else:
                assert math.isclose(got["tilt_deg"], exp["tilt_deg"], rel_tol=1e-6, abs_tol=1e-6)

    for item in v["model_info"]:
        got = decode_model_info(bytes.fromhex(item["bytes"]))
        exp = item["decoded"]
        assert got["slot"] == exp["slot"]
        assert got["slot_state"] == exp["slot_state"]
        assert got["command"] == exp["command"]
        assert got["name"] == exp["name"]
        assert got["onnx_sha"] == exp["onnx_sha"]
        assert got["done"] == exp["done"]
        assert got["steps"] == exp["steps"]
        assert got["mouth_steps"] == exp["mouth_steps"]

    for item in v["aux_port"]:
        got = decode_aux_port(bytes.fromhex(item["bytes"]))
        exp = item["decoded"]
        assert got["role"] == AUX_ROLES[exp["role"]]
        assert got["baud"] == exp["baud"]
        assert got["allowed_bauds"] == exp["bauds"]

    for item in v["cues"]:
        got = decode_cues(bytes.fromhex(item["bytes"]))
        exp = item["decoded"]
        assert got["source"] == exp["source"]
        for s in range(15):
            for moment, tracks in exp["cues"][s].items():
                assert got["cues"][s][moment] == [t for t in tracks if t != 0]


def test_preset_action_cues_match_factory_sound_bank():
    bank = json.loads(FACTORY_BANK_FILE.read_text(encoding="utf-8"))
    mix = {m["name"]: m["tracks"] for m in bank["mixes"]}
    assert PRESET_ACTION_CUES["pick"] == {
        "start": mix["pickStart"],
        "mouth": mix["pick"],
        "done": mix["pickEnd"],
    }
    assert PRESET_ACTION_CUES["roll"] == {"start": mix["roll"]}
    assert PRESET_ACTION_CUES["getup"] == {"done": mix["getup"]}
    assert PRESET_ACTION_CUES["sit"] == {"hold": mix["sit"], "release": mix["sitUp"]}
    assert PRESET_ACTION_CUES["excited"] == {"start": mix["expressive"]}


class _FakeAio45Transport:
    def __init__(self, status_bytes: bytes) -> None:
        self.status_bytes = status_bytes
        self.sent_payloads: list[bytes] = []
        self._rx = bytearray()
        self._tx_dec = FrameDecoder()

    def write(self, data: bytes) -> int:
        self._tx_dec.feed(data)
        while (req := self._tx_dec.pop()) is not None:
            self.sent_payloads.append(req.payload)
            reply = encode_frame(req.opcode | 0x80, req.seq, bytes([OK]) + self.status_bytes)
            self._rx.extend(reply)
        return len(data)

    def read(self, size: int) -> bytes:
        chunk = bytes(self._rx[:size])
        del self._rx[:size]
        return chunk

    def close(self) -> None:
        pass


def test_drive_session_primes_stand_zero_before_arming():
    v = _load_vectors()
    fake = _FakeAio45Transport(bytes.fromhex(v["status"][0]["bytes"]))
    seen_statuses = []
    client = Aio45Client(transport=fake)
    with DriveSession(client, period_s=0.02, on_status=seen_statuses.append) as drv:
        drv.stand_up()
        drv.set_velocity(forward=40, left=-10, turn=25)
        deadline = time.monotonic() + 0.5
        while len(fake.sent_payloads) < 3 and time.monotonic() < deadline:
            time.sleep(0.01)

    # First packet MUST be stand=False priming frame; subsequent packet carries stand=True + velocities;
    # exit packet cleanly sends stand=False torque release.
    assert fake.sent_payloads[0] == encode_drive(stand=False)
    assert encode_drive(stand=True, forward=40, left=-10, turn=25) in fake.sent_payloads[1:]
    assert fake.sent_payloads[-1] == encode_drive(stand=False)
    assert len(seen_statuses) >= 2
