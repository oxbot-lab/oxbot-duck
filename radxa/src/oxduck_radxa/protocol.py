"""Zero-dependency OX binary protocol codec for FLOW AIO45 (AT32F435).

Matches `firmware/docs/protocol.md` and `firmware/tools/servo_bridge.py` byte-for-byte
across USB-C, BLE, and the rear GPS header UART7 (up to 1.5 Mbaud).
"""
from __future__ import annotations

from dataclasses import dataclass
import math
import struct

MAGIC = b"OX"
VERSION = 1
MAX_PAYLOAD = 512
SLOTS = 15
WALK_SLOT = 0

COMMANDS: dict[str, int] = {
    "INFO": 1,
    "STATUS": 2,
    "DEBUG": 3,
    "BUILD_INFO": 4,
    "IMU": 5,
    "RC": 6,
    "SERVO_INFO": 7,
    "BUS_DIAGNOSTICS": 8,
    "BUS_TRACE": 9,
    "SWITCHES": 10,
    "AUX_PORT": 11,
    "BOOTLOADER": 12,
    "DISARM": 13,
    "RX_BIND": 14,
    "MODELS": 15,
    "CALIBRATE": 16,
    "ARM": 17,
    "KEEPALIVE": 18,
    "DRIVE": 19,
    "EXCHANGE": 20,
    "SOUND": 21,
}
(
    INFO,
    STATUS,
    DEBUG,
    BUILD_INFO,
    IMU,
    RC,
    SERVO_INFO,
    BUS_DIAGNOSTICS,
    BUS_TRACE,
    SWITCHES,
    AUX_PORT,
    BOOTLOADER,
    DISARM,
    RX_BIND,
    MODELS,
    CALIBRATE,
    ARM,
    KEEPALIVE,
    DRIVE,
    EXCHANGE,
    SOUND,
) = COMMANDS.values()
COMMAND_NAMES: dict[int, str] = {code: name for name, code in COMMANDS.items()}

OK, BAD_FRAME, NO_COMMAND, BAD_REQUEST, NOT_NOW, FAILED = range(6)
STATUS_NAMES: dict[int, str] = {
    OK: "OK",
    BAD_FRAME: "BAD_FRAME",
    NO_COMMAND: "NO_COMMAND",
    BAD_REQUEST: "BAD_REQUEST",
    NOT_NOW: "NOT_NOW",
    FAILED: "FAILED",
}

WHY: dict[int, tuple[str, str]] = {
    1: ("FRAME", "帧格式或 CRC 校验错误"),
    16: ("ABSENT", "当前主控板配置下未开放此命令"),
    32: ("MALFORMED", "请求长度或子命令格式错误"),
    33: ("VALUE", "参数超出允许范围"),
    34: ("ORDER", "操作步骤顺序错误"),
    35: ("MODEL_FILE", "模型文件头或大小无效"),
    36: ("MODEL_KIND", "模型类别与目标槽位不匹配"),
    64: ("WALKING", "机器鸭正处于上力状态，请先松力"),
    65: ("LEASED", "舵机总线正被其他主机持有租约"),
    66: ("NOT_ARMED", "当前连接尚未获取写舵机租约"),
    67: ("FLASH_BUSY", "片外 Flash 正忙，请稍后重试"),
    68: ("SAMPLING", "标定采样正在进行中"),
    69: ("DRIVEN_ELSEWHERE", "另一条连接正在发送 DRIVE 控制指令"),
    70: ("SOUND_FULL", "音频发送队列已满"),
    96: ("INTERNAL", "固件内部错误"),
    97: ("LINK_RESET", "通信链路在请求期间发生复位"),
    98: ("SERVO_SILENT", "舵机无应答（请检查 XT30 电池供电）"),
    99: ("SERVO_BUS", "舵机总线收发错误"),
    100: ("SERVO_REPLY", "舵机回包校验错误或存在重复 ID"),
    101: ("RECEIVER_SEND", "接收机命令发送失败"),
    102: ("FLASH", "片外 Flash 读写或校验错误"),
    103: ("CAPTURE_TORQUE", "标定采样期间发生上力"),
    104: ("CAPTURE_NO_REPLY", "标定采样期间舵机无应答"),
    105: ("JOINT_MOVED", "标定采样期间检测到关节移动"),
    106: ("JOINT_BAD", "关节零点或窗口超出有效范围"),
    107: ("IMU_UNUSABLE", "IMU 无法读取"),
    108: ("IMU_TOO_FEW", "IMU 有效样本不足 250 个"),
    109: ("NOT_GRAVITY", "加速度模长不在 0.85–1.15 g 区间"),
    110: ("BODY_MOVED", "IMU 采样期间检测到机身抖动"),
    111: ("ROTATING", "IMU 采样期间角速度过大"),
    112: ("TILT", "低头采样倾角不在 10–50° 范围内"),
    113: ("GYRO_DIFFERS", "两次采样陀螺仪零偏差异过大"),
    114: ("BAD_ROTATION", "解算出的旋转矩阵无效"),
    115: ("CANCELLED", "操作已取消"),
}

STATES: dict[int, str] = {
    0: "开机等待 CH5 / DRIVE 先关一次",
    1: "松力待命",
    2: "正在站起",
    3: "走路中",
    4: "已停止（等待开关复位）",
    5: "执行动作中",
    6: "摔倒保护（准备起身）",
    7: "起身受阻已松力",
}

STOPS: dict[int, str] = {
    0: "",
    1: "站起过程中拨关 CH5",
    2: "CH5 拨关",
    3: "遥控信号断开超过 1 秒",
    4: "机身倾斜超过限值",
    5: "舵机或 IMU 超过 150 ms 无数据",
    6: "有关节停在标定范围外，请先手动扳回",
    7: "上力时舵机总线出错",
    8: "收到上位机 DISARM 急停",
    9: "拨开 CH5 时摇杆未回中",
    10: "未装载可用走路模型或关节标定缺失",
    11: "舵机总线被上位机 ARM 租约占用",
    12: "策略观测或输出出现 NaN/Inf",
    13: "动作结束仍倾斜且未装摔倒自起动作",
    14: "上位机 DRIVE 控制超时（超过 1 秒未续发）",
    15: "上位机发来站起关（DRIVE）",
    16: "髋俯仰在范围外且舵机曾断电",
    17: "髋俯仰未能平滑带回窗口内",
    18: "电池欠压保护（≤ 6.6 V），已松力",
    19: "起身卡住，已松力",
}

BUS_USERS: dict[int, str] = {
    0: "无（松力）",
    1: "ELRS 遥控器",
    2: "当前连接（DRIVE）",
    3: "其他连接（DRIVE）",
    4: "当前连接（ARM 租约）",
    5: "其他连接（ARM 租约）",
}

AUX_ROLES: dict[int, str] = {1: "unused", 2: "audio", 3: "computer"}
AUX_ROLE_IDS: dict[str, int] = {name: code for code, name in AUX_ROLES.items()}

INFO_VERSION = 1
INFO_HEAD_BYTES = 40
STATUS_VERSION = 1
STATUS_FORMAT = "<14B15h4I3ff3f3fH"
STATUS_BYTES = struct.calcsize(STATUS_FORMAT)
MODEL_INFO_FORMAT = "<4B2I2I4BH3I32sf5I5B3I3B4H2f"
MODEL_INFO_BYTES = struct.calcsize(MODEL_INFO_FORMAT)
AUX_PORT_FORMAT = "<4B2IB"
AUX_PORT_HEAD_BYTES = struct.calcsize(AUX_PORT_FORMAT)
CUE_MOMENTS = ("start", "mouth", "done", "hold", "release")
CUE_TRACKS = 3


class BridgeError(Exception):
    """Base error for FLOW AIO45 OX protocol failures."""


class ProtocolError(BridgeError):
    """Malformed frame, CRC mismatch, or unexpected version."""


class ResponseTimeout(BridgeError):
    """Timed out waiting for a matching sequence reply from AIO45."""


class BridgeStatusError(BridgeError):
    """AIO45 explicitly rejected or failed an operation with (status, why)."""

    def __init__(self, status: int, why: int, data: bytes = b""):
        self.status = status
        self.why = why
        self.data = data
        self.status_name = STATUS_NAMES.get(status, f"STATUS_{status}")
        self.name, self.text = WHY.get(why, (f"WHY_{why}", f"未知原因 ({why})"))
        super().__init__(f"{self.status_name}/{self.name}: {self.text}")


def status_of(why: int) -> int:
    if why == 0:
        return OK
    if why < 16:
        return BAD_FRAME
    if why < 32:
        return NO_COMMAND
    if why < 64:
        return BAD_REQUEST
    if why < 96:
        return NOT_NOW
    return FAILED


def crc16(data: bytes) -> int:
    """CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ (0x1021 if (crc & 0x8000) else 0)) & 0xFFFF
    return crc


def encode_frame(opcode: int, seq: int, payload: bytes = b"") -> bytes:
    if isinstance(opcode, bool) or not isinstance(opcode, int) or not 0 <= opcode <= 255:
        raise ValueError("opcode must be in 0..255")
    if isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
        raise ValueError("seq must be in 0..65535")
    if not isinstance(payload, (bytes, bytearray)) or len(payload) > MAX_PAYLOAD:
        raise ValueError(f"payload must be bytes of length <= {MAX_PAYLOAD}")
    raw = bytes(payload)
    header_and_body = struct.pack("<2sBBHH", MAGIC, VERSION, opcode, seq, len(raw)) + raw
    return header_and_body + struct.pack("<H", crc16(header_and_body))


@dataclass(frozen=True)
class Frame:
    opcode: int
    seq: int
    payload: bytes


class FrameDecoder:
    """Incremental OX frame stream parser resilient to leading line noise."""

    def __init__(self) -> None:
        self.buffer = bytearray()

    def feed(self, chunk: bytes) -> None:
        self.buffer.extend(chunk)

    def pop(self) -> Frame | None:
        start = self.buffer.find(MAGIC)
        if start < 0:
            self.buffer[:] = b"O" if self.buffer.endswith(b"O") else b""
            return None
        if start > 0:
            del self.buffer[:start]
        if len(self.buffer) < 8:
            return None
        _, version, opcode, seq, count = struct.unpack_from("<2sBBHH", self.buffer)
        if version != VERSION:
            self.buffer.clear()
            raise ProtocolError(f"unsupported frame version {version}")
        if count > MAX_PAYLOAD:
            self.buffer.clear()
            raise ProtocolError(f"frame payload too large: {count}")
        total = count + 10
        if len(self.buffer) < total:
            return None
        packet = bytes(self.buffer[:total])
        del self.buffer[:total]
        expected_crc = struct.unpack_from("<H", packet, total - 2)[0]
        if crc16(packet[:-2]) != expected_crc:
            raise ProtocolError("frame CRC16 mismatch")
        return Frame(opcode=opcode, seq=seq, payload=packet[8:-2])


@dataclass(frozen=True)
class BridgeInfo:
    info_version: int
    firmware: str
    commit: str
    dirty: bool
    serial: str
    board: str
    reset_flags: int
    commands: dict[int, int]

    def has(self, opcode: int, version: int = 1) -> bool:
        return self.commands.get(opcode, 0) >= version


def decode_info(data: bytes) -> BridgeInfo:
    if len(data) < 3 or data[0] != INFO_VERSION:
        raise ProtocolError(f"unsupported INFO version: {data[0] if data else 'empty'}")
    head, count = data[1], data[2]
    if head < INFO_HEAD_BYTES or len(data) < head + count:
        raise ProtocolError("INFO reply shorter than declared header + command table")
    reset_flags, major, minor, patch, build = struct.unpack_from("<B3BB", data, 3)
    if reset_flags & 0x03:
        raise ProtocolError("invalid INFO reset_flags low bits")
    commit = data[8:12]
    board_raw = bytes(data[24:40]).split(b"\0", 1)[0]
    if not board_raw.isascii():
        raise ProtocolError("INFO board name is not ASCII")
    table = data[head : head + count]
    return BridgeInfo(
        info_version=data[0],
        firmware=f"{major}.{minor}.{patch}" + ("-dev" if (build & 1) else ""),
        commit=commit.hex() if any(commit) else "",
        dirty=bool(build & 2),
        serial=bytes(data[12:24]).hex().upper(),
        board=board_raw.decode("ascii"),
        reset_flags=reset_flags,
        commands={op: ver for op, ver in enumerate(table) if ver},
    )


def _tilt_deg(grav: list[float]) -> float | None:
    if not any(grav):
        return None
    return math.degrees(math.acos(max(-1.0, min(1.0, -grav[2]))))


def decode_status(data: bytes) -> dict:
    """Decode the 102-byte STATUS reply (also returned by every DRIVE request)."""
    if len(data) < STATUS_BYTES or data[0] < STATUS_VERSION:
        raise ProtocolError("unsupported STATUS version or length")
    it = iter(struct.unpack(STATUS_FORMAT, data[:STATUS_BYTES]))

    def take(n: int = 1):
        return next(it) if n == 1 else [next(it) for _ in range(n)]

    version, state, stop, flags, bus_user, action_slot = take(6)
    model_status = [(b >> shift) & 0x0F for b in take(8) for shift in (0, 4)][:SLOTS]
    position = take(15)
    now_ms, rc_age_ms, lost_replies, write_errors = take(4)
    cmd = take(3)
    mouth_deg = take()
    grav = take(3)
    gyro_rad = take(3)
    battery_mv = take()
    return {
        "version": version,
        "state": state,
        "last_stop": stop,
        "ready": bool(flags & 1),
        "rc_valid": bool(flags & 2),
        "switch_on": bool(flags & 4),
        "imu_valid": bool(flags & 8),
        "stored_calibration": bool(flags & 16),
        "calibration_problem": bool(flags & 32),
        "bus_user": bus_user,
        "action_slot": action_slot,
        "model_status": model_status,
        "position": position,
        "now_ms": now_ms,
        "rc_age_ms": None if rc_age_ms == 0xFFFFFFFF else rc_age_ms,
        "lost_replies": lost_replies,
        "write_errors": write_errors,
        "cmd": cmd,
        "mouth_deg": mouth_deg,
        "grav": grav,
        "gyro_rad": gyro_rad,
        "battery_mv": None if battery_mv == 0xFFFF else battery_mv,
        "tilt_deg": _tilt_deg(grav),
    }


def encode_drive(
    *,
    stand: bool = True,
    mouth: bool = False,
    slot: int = 0,
    forward: int = 0,
    left: int = 0,
    turn: int = 0,
) -> bytes:
    """Encode the 5-byte DRIVE payload (`protocol.md` 6.17).

    `forward`, `left`, `turn` are integer percentages in `-100..100`
    (deadzone 20%, max forward 0.20 m/s, max backward 0.18 m/s).
    `slot` is `0` (no action switch) or `1..14`.
    """
    if not 0 <= slot < SLOTS:
        raise ValueError(f"slot must be 0..{SLOTS - 1}, got {slot}")
    for name, val in (("forward", forward), ("left", left), ("turn", turn)):
        if not -100 <= int(val) <= 100:
            raise ValueError(f"{name} must be in -100..100, got {val}")
    switches = (1 if stand else 0) | (2 if mouth else 0)
    return struct.pack("<BBbbb", switches, slot, int(forward), int(left), int(turn))


def decode_model_info(data: bytes) -> dict:
    """Decode the 130-byte MODELS reply (`MODELS_READ = [0, slot]`)."""
    if len(data) < MODEL_INFO_BYTES or data[0] < 1:
        raise ProtocolError("unsupported MODELS reply length or version")
    vals = struct.unpack(MODEL_INFO_FORMAT, data[:MODEL_INFO_BYTES])
    raw_name = vals[16].split(b"\0", 1)[0]
    return {
        "version": vals[0],
        "progress_state": vals[1],
        "progress_why": vals[2],
        "progress_slot": vals[3],
        "progress_done": vals[4],
        "progress_total": vals[5],
        "written_bytes": vals[6],
        "upload_total": vals[7],
        "slot": vals[8],
        "slot_state": vals[9],
        "command": vals[10],
        "weights": vals[11],
        "test_vectors": vals[12],
        "data_bytes": vals[13],
        "data_crc32": vals[14],
        "onnx_sha": vals[15],
        "onnx_sha_head": f"{vals[15]:08x}",
        "name": raw_name.decode("utf-8", errors="replace"),
        "selftest_error": vals[17],
        "requested": vals[18],
        "not_ready": vals[19],
        "done": vals[20],
        "timed_out_tilted": vals[21],
        "prepare_us": vals[22],
        "jedec_id": (vals[23], vals[24], vals[25]),
        "arena_state": vals[26],
        "arena_slot": vals[27],
        "flash_loads_ok": vals[28],
        "flash_loads_failed": vals[29],
        "last_load_us": vals[30],
        "trigger": vals[31],
        "flags": vals[32],
        "tilt_deg": vals[33],
        "steps": vals[34],
        "min_steps": vals[35],
        "phase_steps": vals[36],
        "mouth_steps": vals[37],
        "leg_alpha": vals[38],
        "head_alpha": vals[39],
    }


def decode_aux_port(data: bytes) -> dict:
    """Decode AUX_PORT reply (`protocol.md` 6.10)."""
    if len(data) < AUX_PORT_HEAD_BYTES or data[0] != 1:
        raise ProtocolError("unsupported AUX_PORT reply")
    _, active_role, saved_role, source, active_baud, saved_baud, count = struct.unpack_from(
        AUX_PORT_FORMAT, data
    )
    end = AUX_PORT_HEAD_BYTES + 4 * count
    if len(data) < end:
        raise ProtocolError("truncated AUX_PORT baud list")
    bauds = list(struct.unpack_from(f"<{count}I", data, AUX_PORT_HEAD_BYTES))
    return {
        "role": AUX_ROLES.get(active_role, f"unknown({active_role})"),
        "baud": active_baud,
        "saved_role": AUX_ROLES.get(saved_role, f"unknown({saved_role})"),
        "saved_baud": saved_baud,
        "source": source,
        "allowed_bauds": bauds,
    }


def decode_cues(data: bytes) -> dict:
    """Decode SOUND 0x04 (226-byte motion cues table)."""
    expected = 1 + SLOTS * len(CUE_MOMENTS) * CUE_TRACKS
    if len(data) != expected:
        raise ProtocolError(f"SOUND cues reply must be {expected} bytes, got {len(data)}")
    cues: list[dict[str, list[int]]] = []
    pos = 1
    for _ in range(SLOTS):
        slot_map: dict[str, list[int]] = {}
        for moment in CUE_MOMENTS:
            tracks = [t for t in data[pos : pos + CUE_TRACKS] if t != 0]
            slot_map[moment] = tracks
            pos += CUE_TRACKS
        cues.append(slot_map)
    return {"source": data[0], "cues": cues}
