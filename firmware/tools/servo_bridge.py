#!/usr/bin/env python3
"""Host client for the Oxbot Duck USB/UART bridge. Importing never opens a port.

This is the framed OX protocol (docs/protocol.md), not the URT-2 raw serial protocol. The CLI
contains read commands and torque-off only; it never enables servo torque.
"""
from __future__ import annotations

import argparse
from bisect import bisect_right
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
import json
import math
import struct
import sys
import threading
import time
from typing import Callable, Protocol

MAGIC = b"OX"  # docs/protocol.md
VERSION = 1
MAX_PAYLOAD = 512
DEFAULT_IDS = tuple(range(10, 15)) + tuple(range(20, 25)) + tuple(range(30, 35))
# The command numbers (include/bridge.h bridge_opcode_t): reads 1-9, settings 10-11, done at
# once 12-14, slow 15-16, sent again and again 17-19, passed on 20-21. INFO 1 and BOOTLOADER 12 as
# always. status_check checks this table against bridge.h.
COMMANDS = {
    "INFO": 1, "STATUS": 2, "DEBUG": 3, "BUILD_INFO": 4, "IMU": 5, "RC": 6, "SERVO_INFO": 7,
    "BUS_DIAGNOSTICS": 8, "BUS_TRACE": 9,
    "SWITCHES": 10, "AUX_PORT": 11,
    "BOOTLOADER": 12, "DISARM": 13, "RX_BIND": 14,
    "MODELS": 15, "CALIBRATE": 16,
    "ARM": 17, "KEEPALIVE": 18, "DRIVE": 19,
    "EXCHANGE": 20, "SOUND": 21,
}
(INFO, STATUS, DEBUG, BUILD_INFO, IMU, RC, SERVO_INFO, BUS_DIAGNOSTICS, BUS_TRACE, SWITCHES, AUX_PORT,
 BOOTLOADER, DISARM, RX_BIND, MODELS, CALIBRATE, ARM, KEEPALIVE, DRIVE, EXCHANGE, SOUND) = COMMANDS.values()
assert list(COMMANDS.values()) == list(range(1, len(COMMANDS) + 1))
RC_STALE_MS = 250  # CLI health only; the robot program owns its own failsafe timing
# A reply's first byte: 0 and the data, or which kind of failure this is. The kind says
# what a host is to do, the failure's second byte (WHY) says why.
OK, BAD_FRAME, NO_COMMAND, BAD_REQUEST, NOT_NOW, FAILED = range(6)
STATUS_NAMES = {
    OK: "OK", BAD_FRAME: "BAD_FRAME", NO_COMMAND: "NO_COMMAND", BAD_REQUEST: "BAD_REQUEST",
    NOT_NOW: "NOT_NOW", FAILED: "FAILED",
}
STATUS_TEXT = {
    BAD_FRAME: "帧坏了，重发",
    NO_COMMAND: "这块板子现在没有这条命令",
    BAD_REQUEST: "请求不对",
    NOT_NOW: "现在不行，过一会儿再试",
    FAILED: "做了，没成",
}
# Why: one table for every command (include/bridge.h bridge_reason_t), a number's range its kind.
# Also what the replies hold that tell how something slow ended: the progress head, CALIBRATE's results.
WHY = {
    1: ("FRAME", "帧坏了（版本、长度或者 CRC 不对），重发"),
    16: ("ABSENT", "这块板子现在没有这条命令（onboard.py info 看命令表；SOUND 要 GPS 插座设成语音板）"),
    32: ("MALFORMED", "请求的格式不对（长度、子命令、舵机包）：工具和固件多半不是一套"),
    33: ("VALUE", "板子不收这个值：超出范围，或者不在允许的写里、目标位置在标定窗口外"),
    34: ("ORDER", "步骤顺序不对：从头再来（上传的顺序；标定要先采样再保存）"),
    35: ("MODEL_FILE", "这个文件放不进来：不是模型文件、文件头不对，或者太大"),
    36: ("MODEL_KIND", "这个位置不收这种模型：位置 0 只放走路模型，别的位置只放动作"),
    64: ("WALKING", "机器鸭上着力，先把 CH5 拨到关（或者发 DISARM）"),
    65: ("LEASED", "有程序正直接控制着舵机（ARM 着），等它结束或者发 DISARM"),
    66: ("NOT_ARMED", "这个连接没有租约，要先 ARM"),
    67: ("FLASH_BUSY", "片外 Flash 正忙（在擦上传的位置，或者后台在读模型），过一会儿再试"),
    68: ("SAMPLING", "标定正在采样（calib cancel 可以取消）"),
    69: ("DRIVEN_ELSEWHERE", "另一个连接正在当遥控器"),
    70: ("SOUND_FULL", "语音板的上一条命令还没发完，过一会儿再试"),
    96: ("INTERNAL", "固件自己对不上（不该出现，请报告）"),
    97: ("LINK_RESET", "处理请求的过程中这个连接复位了，再试一次"),
    98: ("SERVO_SILENT", "舵机没有回应（舵机上电了吗：舵机的电只从电池来）"),
    99: ("SERVO_BUS", "舵机总线出错：发不出去或者收的时候出错，多半是舵机没上电（bus-diagnostics 看卡在哪一步）"),
    100: ("SERVO_REPLY", "舵机的回包不对：不完整、不是要的那个，或者回得太多，多半是接了两颗同编号的舵机"),
    101: ("RECEIVER_SEND", "给接收机的命令没发出去"),
    102: ("FLASH", "片外 Flash 出错：没找到芯片、读写出错、一直忙，或者写进去读回来不一样"),
    103: ("CAPTURE_TORQUE", "采样中机器鸭上力了，或者有程序 ARM 了，这次作废"),
    104: ("CAPTURE_NO_REPLY", "舵机没回应（舵机上电了吗）"),
    105: ("JOINT_MOVED", "关节动了：采样时有关节读数的散布超过 12 个计数"),
    106: ("JOINT_BAD", "关节零点或窗口不合理"),
    107: ("IMU_UNUSABLE", "IMU 读不了"),
    108: ("IMU_TOO_FEW", "IMU 样本不到 250 个"),
    109: ("NOT_GRAVITY", "加速度模长不在 0.85–1.15 g"),
    110: ("BODY_MOVED", "机身动了或者在抖"),
    111: ("ROTATING", "角速度太大或者不稳"),
    112: ("TILT", "低头角度不在 10–50°"),
    113: ("GYRO_DIFFERS", "放平和低头两次的陀螺仪平均值相差太多"),
    114: ("BAD_ROTATION", "算出来的旋转矩阵没通过检查"),
    115: ("CANCELLED", "被取消"),
}
WHY_BY_NAME = {name: number for number, (name, _) in WHY.items()}
assert len(WHY_BY_NAME) == len(WHY)


def status_of(why: int) -> int:
    """The kind a reason belongs to: its range."""
    return OK if why == 0 else BAD_FRAME if why < 16 else NO_COMMAND if why < 32 else \
        BAD_REQUEST if why < 64 else NOT_NOW if why < 96 else FAILED


def why_text(why: int) -> str:
    """A reason in words; one this table does not have (a later firmware's) by its kind."""
    if why in WHY:
        return WHY[why][1]
    return f"{STATUS_TEXT.get(status_of(why), '失败')}（原因 {why}，这份工具不认识）"


# The head of MODELS's and CALIBRATE's replies (include/bridge.h BRIDGE_PROGRESS_*):
# something slow the board does by itself after a step that answered at once. Version, state, the
# reason it failed (a WHY number, FAILED only), which one it is (the command says), u32 done and u32
# total (the command says in what).
PROGRESS_BYTES = 12
PROGRESS_NONE, PROGRESS_RUNNING, PROGRESS_DONE, PROGRESS_FAILED = range(4)
PROGRESS_STATES = {PROGRESS_NONE: "没有", PROGRESS_RUNNING: "进行中", PROGRESS_DONE: "完成", PROGRESS_FAILED: "失败"}


def decode_progress(data: bytes) -> dict:
    if len(data) < PROGRESS_BYTES:
        raise ProtocolError("reply shorter than the progress head")
    done, total = struct.unpack_from("<2I", data, 4)
    return {"state": data[1], "why": data[2], "which": data[3], "done": done, "total": total}


def wait_done(ask: Callable[[], bytes], *, every: float = 0.2, running: Callable[[dict], None] | None = None) -> bytes:
    """Ask again (ask returns a MODELS or CALIBRATE reply) until its progress is no longer running;
    the last reply. running, if given, sees each progress while it runs."""
    while True:
        data = ask()
        progress = decode_progress(data)
        if progress["state"] != PROGRESS_RUNNING:
            return data
        if running is not None:
            running(progress)
        time.sleep(every)

IMU_STATES = {
    0: "disabled", 1: "initializing", 2: "ready", 3: "not_found",
    4: "io_error", 5: "config_error", 6: "no_data",
}

DIAGNOSTIC_STAGES = {
    0: ("idle", "尚未记录总线收发阶段"),
    1: ("pin_low_before_tx", "发送前检测到总线引脚为数字低电平"),
    2: ("txe_timeout", "等待发送数据寄存器空闲超时"),
    3: ("tx_deadline", "发送阶段超过总时限"),
    4: ("tc_timeout", "等待最后一位发送完成超时"),
    5: ("rx_error", "接收阶段检测到串口错误"),
    6: ("usb_session_changed", "收发期间 USB 会话发生变化"),
    7: ("rx_timeout", "等待舵机回复超时"),
    8: ("rx_incomplete", "收到的回复未形成完整数据包"),
    9: ("rx_overflow", "接收数据超过缓冲区容量"),
    10: ("tx_complete", "发送已完成；不代表收到有效舵机应答"),
    11: ("uart_session_changed", "收发期间 UART 上行发生错误或溢出"),
}


class BridgeError(Exception):
    """An operation did not complete successfully; writes are never retried."""


class ProtocolError(BridgeError):
    pass


class ResponseTimeout(BridgeError):
    pass


class BridgeStatusError(BridgeError):
    """The board answered with a failure: its kind (status), the reason (why), and, after an
    EXCHANGE only, what the servos had sent (data). text is the reason in words."""

    def __init__(self, status: int, why: int, data: bytes = b""):
        self.status, self.why, self.data = status, why, data
        self.name = WHY.get(why, (f"REASON_{why}",))[0]
        self.text = why_text(why)
        super().__init__(f"{STATUS_NAMES.get(status, f'STATUS_{status}')} / {self.name}：{self.text}")

    def because(self, *names: str) -> bool:
        """Whether the reason is one of these (WHY's names)."""
        return self.name in names


class ServoStatusError(BridgeError):
    def __init__(self, servo_id: int, status: int):
        self.servo_id, self.status = servo_id, status
        super().__init__(f"servo {servo_id} reported error bits 0x{status:02x}")


class Transport(Protocol):
    def read(self, size: int) -> bytes: ...
    def write(self, data: bytes) -> int: ...
    def close(self) -> None: ...


def _u8(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 255:
        raise ValueError(f"{name} must be an integer in 0..255")
    return value


def _servo_id(value: int, *, broadcast: bool = False) -> int:
    _u8(value, "servo ID")
    if value > (254 if broadcast else 253):
        raise ValueError("servo ID must be 0..253 (254 is broadcast only)")
    return value


def crc16(data: bytes) -> int:
    """CRC-16/CCITT-FALSE: polynomial 0x1021, initial value 0xffff."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ (0x1021 if crc & 0x8000 else 0)) & 0xFFFF
    return crc


def encode_frame(opcode: int, seq: int, payload: bytes = b"") -> bytes:
    _u8(opcode, "opcode")
    if isinstance(seq, bool) or not isinstance(seq, int) or not 0 <= seq <= 0xFFFF:
        raise ValueError("sequence must be 0..65535")
    if not isinstance(payload, bytes) or len(payload) > MAX_PAYLOAD:
        raise ValueError("payload must be bytes of length at most 512")
    message = struct.pack("<2sBBHH", MAGIC, VERSION, opcode, seq, len(payload)) + payload
    return message + struct.pack("<H", crc16(message))


@dataclass(frozen=True)
class Frame:
    opcode: int
    seq: int
    payload: bytes


class FrameDecoder:
    """Decode arbitrary chunks, discard non-frame noise, fail on malformed frames."""
    def __init__(self):
        self.buffer = bytearray()

    def feed(self, chunk: bytes) -> None:
        self.buffer.extend(chunk)

    def pop(self) -> Frame | None:
        start = self.buffer.find(MAGIC)
        if start < 0:
            # A final X may be the first half of magic in the next USB chunk.
            self.buffer[:] = b"X" if self.buffer.endswith(b"X") else b""
            return None
        if start:
            del self.buffer[:start]
        if len(self.buffer) < 8:
            return None
        _, version, opcode, seq, count = struct.unpack_from("<2sBBHH", self.buffer)
        if version != VERSION:
            self.buffer.clear()
            raise ProtocolError(f"unsupported response version {version}")
        if count > MAX_PAYLOAD:
            self.buffer.clear()
            raise ProtocolError(f"response payload too large: {count}")
        total = count + 10
        if len(self.buffer) < total:
            return None
        packet = bytes(self.buffer[:total])
        del self.buffer[:total]
        if crc16(packet[:-2]) != struct.unpack_from("<H", packet, total - 2)[0]:
            raise ProtocolError("response CRC mismatch; operation result is unknown")
        return Frame(opcode, seq, packet[8:-2])


def servo_packet(servo_id: int, instruction: int, params: bytes = b"") -> bytes:
    _servo_id(servo_id, broadcast=True)
    _u8(instruction, "instruction")
    if not isinstance(params, bytes) or len(params) > 253:
        raise ValueError("servo params must be bytes of length at most 253")
    body = bytes((servo_id, len(params) + 2, instruction)) + params
    return b"\xff\xff" + body + bytes(((~sum(body)) & 0xFF,))


def parse_servo_packet(packet: bytes) -> tuple[int, int, bytes]:
    """Validate a Feetech instruction or status packet, returning ID/code/params."""
    if not isinstance(packet, bytes) or len(packet) < 6 or packet[:2] != b"\xff\xff":
        raise ProtocolError("invalid Feetech packet header")
    if packet[2] == 255 or packet[3] < 2 or packet[3] + 4 != len(packet):
        raise ProtocolError("invalid Feetech ID or packet length")
    if sum(packet[2:]) & 0xFF != 0xFF:
        raise ProtocolError("Feetech packet checksum mismatch")
    return packet[2], packet[4], packet[5:-1]


def analyze_trace(snapshot: dict) -> dict:
    """Offline 8N1 decoding of sampled digital edges; never accesses hardware.

    Edges toggle initial_level. A falling edge starts a byte; data and stop bits
    are sampled at their centers. Results are inconclusive when sampling gaps
    exceed half a bit or edges overflow, even if decoded bytes look correct.
    """
    result = {
        "sampling_reliable": False, "reliable": False, "reasons": [], "decoded_hex": "", "frames": [],
        "expected_prefix_match": None, "full_tx_match": None,
    }
    reasons = result["reasons"]
    if not snapshot["captured"]:
        reasons.append("未捕获有效数字波形")
        return result
    cpu_hz, baud = snapshot["cpu_hz"], snapshot["baud"]
    if cpu_hz <= 0 or baud <= 0:
        reasons.append("缺少有效 CPU 时钟或波特率，无法确定采样时刻")
        return result
    bit_cycles = cpu_hz / baud
    if snapshot["edge_overflow"]:
        reasons.append("边沿记录溢出，译码不可靠")
    if snapshot["max_sample_gap_cycles"] > bit_cycles / 2:
        reasons.append("最大采样间隔超过半个位周期，译码不可靠")
    result["sampling_reliable"] = not reasons
    result["bit_time_us"] = 1000000 / baud
    edges = snapshot["edges_cycles"]
    initial = snapshot["initial_level"]
    duration = snapshot["duration_cycles"]
    prefix = bytes.fromhex(snapshot["tx_prefix_hex"])

    def level_at(cycle):
        return initial ^ (bisect_right(edges, cycle) & 1)

    next_start = 0.0
    decoded = []
    framing_error = False
    truncated = False
    for index, start in enumerate(edges):
        level_after = initial ^ ((index + 1) & 1)
        if level_after != 0 or start + 1e-9 < next_start:
            continue
        stop_center = start + 9.5 * bit_cycles
        if stop_center > duration:
            truncated = True
            reasons.append("末尾字节捕获不完整，保留原始边沿供检查")
            break
        value = sum(level_at(start + (1.5 + bit) * bit_cycles) << bit for bit in range(8))
        start_valid = level_at(start + 0.5 * bit_cycles) == 0
        stop_valid = level_at(stop_center) == 1
        frame = {"start_cycle": start, "start_us": start * 1000000 / cpu_hz,
                 "value": value, "start_valid": start_valid, "stop_valid": stop_valid}
        result["frames"].append(frame)
        decoded.append(value)
        if not start_valid or not stop_valid:
            framing_error = True
            # A broken frame destroys prefix alignment. Do not reinterpret its
            # data/stop edges as a subsequent byte and claim a recovered match.
            break
        # Recorded edges can each lag their true edge by up to max_sample_gap.
        # With a verified high stop center and <= half-bit sample gaps, a next
        # falling edge after that center can begin a back-to-back byte even if
        # the recorded start-to-start interval is slightly below ten bits.
        next_start = stop_center
    result["decoded_hex"] = bytes(decoded).hex(" ")
    result["truncated_capture"] = truncated
    if framing_error:
        reasons.append("起始位或停止位中心采样不符合 8N1")
    if not snapshot["tx_complete"]:
        reasons.append("发送尚未标记完成，不能确认完整发送匹配")
    result["reliable"] = not reasons
    if not result["sampling_reliable"]:
        return result
    # A complete decoded prefix may be compared, but never extrapolate beyond
    # the known prefix or claim a full match for truncated/incomplete captures.
    compared_count = min(len(decoded), len(prefix))
    compared_frames = result["frames"][:compared_count]
    if compared_count and (
        bytes(decoded[:compared_count]) != prefix[:compared_count]
        or any(not f["start_valid"] or not f["stop_valid"] for f in compared_frames)
    ):
        result["expected_prefix_match"] = False
    elif len(prefix) and len(decoded) >= len(prefix):
        result["expected_prefix_match"] = True
    if result["expected_prefix_match"] is False:
        result["full_tx_match"] = False
    elif (snapshot["tx_complete"] and not snapshot["prefix_truncated"]
          and not truncated and not framing_error and len(prefix) == snapshot["total_tx_len"]
          and len(decoded) == snapshot["total_tx_len"]):
        result["full_tx_match"] = result["expected_prefix_match"]
    return result


# Every command's name by its number, for INFO's command table (include/bridge.h bridge_opcode_t).
COMMAND_NAMES = {number: name for name, number in COMMANDS.items()}
# BRIDGE_INFO_VERSION: 4 has this boot's reset flags and no lease in it; 5 the same reply for
# the command numbers in include/bridge.h.
INFO_VERSION = 1  # every command is version 1 in firmware 1.0.0
CALIBRATE_VERSION = 1  # BRIDGE_CALIBRATE_VERSION
INFO_HEAD_BYTES = 40  # BRIDGE_INFO_HEAD_SIZE: what the head holds; a later one may be longer


@dataclass(frozen=True)
class BridgeInfo:
    """INFO (docs/protocol.md INFO): who the board is and what it can do, the same
    for the whole boot and on every port. Who has the servo bus is STATUS's (onboard.decode)."""
    info_version: int
    firmware: str  # the image's version as BUILD_INFO's version= has it: 1.2.3, or 1.2.3-dev
    commit: str  # the commit's first 8 hex digits; empty when the image was not built from git
    dirty: bool  # built with uncommitted changes
    serial: str  # the chip's unique ID, 24 hex digits: the USB serial number
    board: str  # the board's name, the build's TARGET
    reset_flags: int  # this boot's reset flags, BRIDGE_RESET_*; reset_cause() says the main one
    commands: dict  # command number -> its version, for every command the board has

    def has(self, opcode: int, version: int = 1) -> bool:
        """The board has this command, at least at this version."""
        return self.commands.get(opcode, 0) >= version


def decode_info(data: bytes) -> BridgeInfo:
    """INFO's reply. The reply says where its command table starts and how long it is: a later
    firmware's longer head or table decodes the same, what this does not know left alone."""
    if len(data) < 3 or data[0] != INFO_VERSION:
        raise ProtocolError(f"INFO 是版本 {data[0] if data else '?'}，这份工具认版本 {INFO_VERSION}："
                            "固件和工具不是同一套，重刷固件或者换对应的工具")
    head, count = data[1], data[2]
    if head < INFO_HEAD_BYTES or len(data) < head + count:
        raise ProtocolError("INFO reply is shorter than its head and command table")
    reset_flags, major, minor, patch, build = struct.unpack_from("<B3BB", data, 3)
    if reset_flags & 0x03:
        raise ProtocolError("INFO reset flags use bits 0 or 1")
    commit = data[8:12]
    board = bytes(data[24:40]).split(b"\0", 1)[0]
    if not board.isascii():
        raise ProtocolError("INFO board name is not ASCII")
    table = data[head:head + count]
    return BridgeInfo(
        info_version=data[0],
        firmware=f"{major}.{minor}.{patch}" + ("-dev" if build & 1 else ""),
        commit=commit.hex() if any(commit) else "",
        dirty=bool(build & 2),
        serial=bytes(data[12:24]).hex().upper(),
        board=board.decode("ascii"),
        reset_flags=reset_flags,
        commands={number: version for number, version in enumerate(table) if version},
    )


@dataclass
class ScanResult:
    online: list[int] = field(default_factory=list)
    missing: list[int] = field(default_factory=list)
    errors: dict[int, str] = field(default_factory=dict)


# INFO byte 3 (BUS_DIAGNOSTICS byte 72, as DIAGNOSTICS, before): CRM_CTRLSTS bits 24..31 read at boot, then cleared
# (include/bridge.h BRIDGE_RESET_*).
RESET_FLAGS = ((0x80, "low_power", "低功耗复位"), (0x40, "window_watchdog", "窗口看门狗复位"),
               (0x20, "watchdog", "看门狗复位：主循环卡住超过约 0.5 秒"),
               (0x10, "software", "固件自己复位：进 DFU、改 EOPB0、刷完固件"),
               (0x08, "power", "上电或电压过低（掉电、电池电压被拉低）"),
               (0x04, "pin", "复位脚（按了复位键或调试器）"))


def reset_cause(flags: int) -> dict:
    """The main reset cause of this boot: the most specific flag set (the pin flag comes with most resets)."""
    for bit, key, text in RESET_FLAGS:
        if flags & bit:
            return {"key": key, "text": text}
    return {"key": "unknown", "text": "没有复位标志"}


class BridgeClient:
    def __init__(self, transport: Transport, *, response_timeout: float = 0.5,
                 clock: Callable[[], float] = time.monotonic):
        if not 0.1 <= response_timeout <= 10:
            raise ValueError("response_timeout must be 0.1..10 seconds")
        self.transport = transport
        self.response_timeout = response_timeout
        self.clock = clock
        self.decoder = FrameDecoder()
        self._seq = 0
        self._armed = False
        self._closed = False
        self._lock = threading.RLock()

    def request(self, opcode: int, payload: bytes = b"") -> bytes:
        with self._lock:
            if self._closed:
                raise BridgeError("client is closed")
            self._seq = (self._seq + 1) & 0xFFFF
            seq = self._seq
            outgoing = encode_frame(opcode, seq, payload)
            if self.transport.write(outgoing) != len(outgoing):
                raise BridgeError("incomplete serial write; command was not retried")
            deadline = self.clock() + self.response_timeout
            while self.clock() < deadline:
                frame = self.decoder.pop()
                if frame is None:
                    chunk = self.transport.read(1024)
                    if chunk:
                        self.decoder.feed(chunk)
                    continue
                if frame.seq != seq:
                    continue  # A delayed reply never satisfies a newer transaction.
                if frame.opcode != (opcode | 0x80):
                    raise ProtocolError("unexpected response opcode for current sequence")
                if not frame.payload:
                    raise ProtocolError("response is missing its status byte")
                status = frame.payload[0]
                if status == OK:
                    return frame.payload[1:]
                # A failure is its kind and the reason; EXCHANGE adds what the servos sent.
                if len(frame.payload) < 2 or status_of(frame.payload[1]) != status:
                    raise ProtocolError("板子回了失败，但不是“哪一类 + 原因”的格式：固件比这份工具旧，要重刷固件")
                raise BridgeStatusError(status, frame.payload[1], frame.payload[2:])
            raise ResponseTimeout("V5 response timed out; command was not retried")

    def info(self) -> BridgeInfo:
        return decode_info(self.request(INFO))

    def calibration(self) -> dict:
        """Read the joint calibration in use (compiled, or stored on the board); no ARM or servo packet.

        CALIBRATE's read 0: its 21-byte head, then the set: kinds, the joints' date (u32), the IMU's
        identifier (u32), then the 15 joints in bus order, 8 bytes each. A joint the table in use
        does not have is all zero there and left out here.
        Goal-position writes to a listed ID outside [goal_min_raw, goal_max_raw]
        are refused by the firmware. Angles: deg = sign * (raw - zero_raw) * 360 / 4095.
        """
        data = self.request(CALIBRATE, bytes([0, 0]))
        if len(data) != 21 + 177 or data[0] != CALIBRATE_VERSION:
            raise ProtocolError("unsupported CALIBRATE version or length")
        block = data[21:]
        version, date = data[0], struct.unpack_from("<I", block, 1)[0]
        joints = {}
        for offset in range(9, 9 + 8 * 15, 8):
            servo_id, sign, zero, low, high = struct.unpack_from("<BbHHH", block, offset)
            if servo_id == 0 and sign == 0:
                continue
            if (servo_id in joints or not 1 <= servo_id <= 253 or sign not in (-1, 1)
                    or not low <= zero <= high <= 4095):
                raise ProtocolError("invalid joint in the calibration in use")
            joints[servo_id] = {
                "zero_raw": zero, "direction_sign": sign,
                "goal_min_raw": low, "goal_max_raw": high,
                "goal_range_deg": sorted(round(sign * (raw - zero) * 360 / 4095, 1) for raw in (low, high)),
            }
        return {"version": version, "calibrated_on": str(date), "joints": joints,
                "angle_formula": "deg = direction_sign * (raw - zero_raw) * 360 / 4095"}

    def rc(self) -> dict:
        """Read the onboard receiver's newest CRSF channels and link statistics; no ARM or servo packet.

        The firmware only forwards what the receiver sent. Failsafe decisions (lost
        link, switch positions) belong to the host. Channels are the raw 11-bit CRSF
        values and the same values in microseconds (centre 1500).
        """
        data = self.request(RC)
        if len(data) != 64:
            raise ProtocolError("RC response must contain exactly 64 data bytes")
        # the fields packed, no reserved bytes
        version, flags, channels_age, link_age, frames, crc_errors, uart_errors = struct.unpack_from("<BBIIIII", data)
        link, channels = data[22:32], struct.unpack_from("<16H", data, 32)
        if version != 1 or flags & ~3:
            raise ProtocolError("unsupported RC version or flags")
        has_channels, has_link = bool(flags & 1), bool(flags & 2)
        if max(channels) > 0x7FF:
            raise ProtocolError("RC channel exceeds 11 bits")
        if not has_channels and (channels_age != 0xFFFFFFFF or any(channels) or frames):
            raise ProtocolError("inconsistent RC no-channels state")
        if not has_link and (link_age != 0xFFFFFFFF or any(link)):
            raise ProtocolError("inconsistent RC no-link-statistics state")
        snr = lambda value: value - 256 if value > 127 else value
        return {
            "version": version, "has_channels": has_channels, "has_link": has_link,
            "receiving": has_channels and channels_age <= RC_STALE_MS,
            "channels_age_ms": channels_age if has_channels else None,
            "channels_raw": list(channels) if has_channels else None,
            "channels_us": [round((c - 992) * 5 / 8 + 1500) for c in channels] if has_channels else None,
            "link_age_ms": link_age if has_link else None,
            "uplink_rssi_dbm": [-link[0], -link[1]] if has_link else None,
            "uplink_link_quality": link[2] if has_link else None,
            "uplink_snr_db": snr(link[3]) if has_link else None,
            "downlink_rssi_dbm": -link[7] if has_link else None,
            "downlink_link_quality": link[8] if has_link else None,
            "rc_frames": frames, "crc_errors": crc_errors, "uart_errors": uart_errors,
        }

    def imu(self) -> dict:
        """Read the latest IMU snapshot in chip axes; no ARM or servo packet.

        This is uncalibrated acceleration/angular rate, not robot orientation.
        timestamp_ms is the MCU read time, not a hardware sample timestamp.
        """
        data = self.request(IMU)
        if len(data) != 40:
            raise ProtocolError("IMU response must contain exactly 40 data bytes")
        (version, state, whoami, flags, sequence, timestamp, age,
         ax, ay, az, gx, gy, gz, temp, accel_fs, gyro_fs, odr, errors) = struct.unpack(
            "<BBBBIII7hHHHI", data)
        if version != 1 or state not in IMU_STATES or flags & ~3:
            raise ProtocolError("unsupported IMU version, state, or flags")
        if (accel_fs, gyro_fs, odr) != (8, 1000, 100):
            raise ProtocolError("unsupported IMU v1 full-scale range or output data rate")
        has_sample, stale = bool(flags & 1), bool(flags & 2)
        if has_sample:
            if whoami != 0x47 or stale != (age > 50):
                raise ProtocolError("inconsistent IMU sample identity, age, or stale flag")
            # Match the firmware: accel/gyro -32768 denotes invalid data;
            # the temperature reset value 0x8000 is also unusable (-222 C).
            if -32768 in (ax, ay, az, gx, gy, gz, temp):
                raise ProtocolError("IMU sample contains invalid/reset raw data")
        elif flags or sequence or timestamp or age != 0xFFFFFFFF or state == 2:
            raise ProtocolError("inconsistent IMU no-sample state, counters, or age")
        accel_g = [raw * accel_fs / 32768 for raw in (ax, ay, az)] if has_sample else None
        gyro_dps = [raw * gyro_fs / 32768 for raw in (gx, gy, gz)] if has_sample else None
        return {
            "version": version, "state": state, "state_name": IMU_STATES[state],
            "whoami": whoami, "flags": flags, "has_sample": has_sample,
            "stale": stale, "usable": state == 2 and has_sample and not stale,
            "sequence": sequence, "timestamp_ms": timestamp, "age_ms": age,
            "accel_raw": [ax, ay, az] if has_sample else None,
            "gyro_raw": [gx, gy, gz] if has_sample else None,
            "temp_raw": temp if has_sample else None,
            "accel_fs_g": accel_fs, "gyro_fs_dps": gyro_fs, "odr_hz": odr,
            "spi_error_count": errors,
            "accel_g": accel_g,
            "accel_m_s2": [value * 9.80665 for value in accel_g] if has_sample else None,
            "gyro_dps": gyro_dps,
            "gyro_rad_s": [math.radians(value) for value in gyro_dps] if has_sample else None,
            "temperature_c": temp / 132.48 + 25 if has_sample else None,
            "coordinate_frame": "sensor_chip_axes", "calibrated": False,
            "measurement": "芯片轴向的未校准加速度和角速度；不是机身姿态或欧拉角",
            "timestamp_source": "MCU millisecond read time; not a hardware sample timestamp",
        }

    def bus_diagnostics(self) -> dict:
        """Read the MCU diagnostic snapshot without ARM or any servo packet."""
        data = self.request(BUS_DIAGNOSTICS)
        # 79 bytes, the servo bus only (this boot's reset flags are INFO's); the pin is 0 or 1; the
        # battery at the latest servo I/O failure at the end
        if len(data) != 79 or data[0] != 1:
            raise ProtocolError("unsupported BUS_DIAGNOSTICS version or length")
        version, stage, pin, *registers = struct.unpack("<BBB7I", data[:31])
        if stage not in DIAGNOSTIC_STAGES or pin not in (0, 1):
            raise ProtocolError("invalid BUS_DIAGNOSTICS stage or digital pin level")
        name, description = DIAGNOSTIC_STAGES[stage]
        result = {
            "version": version,
            "stage": stage,
            "stage_name": name,
            "stage_description": description,
            "pin_level": pin,
            "pin_level_description": {
                0: "数字低电平；不是电压测量值",
                1: "数字高电平；不是电压测量值，也不证明电气兼容",
            }[pin],
        }
        result.update(zip(("uart_sr", "uart_cr1", "uart_cr3", "rx_errors",
                           "gpio_idr", "gpio_pupdr", "gpio_moder"), registers))
        result.update(zip(("gpio_otyper", "gpio_afr", "gpio_odr", "uart_brr"),
                          struct.unpack("<4I", data[31:47])))
        result.update(zip(("rx_gpio_edge_count", "rx_gpio_low_samples", "rx_gpio_sample_count",
                           "rx_gpio_window_cycles", "rx_gpio_max_gap_cycles", "rx_irq_bytes"),
                          struct.unpack("<6I", data[47:71])))
        at_ms, mv, low_mv = struct.unpack("<I2H", data[71:79])
        result["servo_fault"] = None if at_ms == 0xFFFFFFFF else {
            "at_ms": at_ms, "battery_mv": None if mv == 0xFFFF else mv, "lowest_mv_256ms_before": None if low_mv == 0xFFFF else low_mv}
        if result["rx_gpio_low_samples"] > result["rx_gpio_sample_count"]:
            raise ProtocolError("BUS_DIAGNOSTICS low samples exceed total GPIO samples")
        result["rx_observation_scope"] = (
            "仅记录接收开启后最初至多 2 ms 的 MCU GPIO 数字采样；"
            "窗口不足或采样间隔较大时，0 边沿不能证明整个等待期间没有回复，"
            "也不能证明信号已到达舵机端。周期为原始计数，不是电压值。"
        )
        return result

    def bus_trace(self) -> dict:
        """Read the last digital TX capture; querying never triggers transmission."""
        data = self.request(BUS_TRACE)
        if len(data) < 24 or len(data) > 440:
            raise ProtocolError("BUS_TRACE response must contain 24..440 data bytes")
        version, flags, initial, prefix_len, total_len, count, cpu_hz, baud, duration, gap = struct.unpack(
            "<BBBBHHIIII", data[:24])
        if version != 1 or flags & ~0x0F or initial not in (0, 1, 255):
            raise ProtocolError("unsupported BUS_TRACE version, flags, or initial digital level")
        if prefix_len > 32 or count > 96 or prefix_len > total_len or len(data) != 24 + prefix_len + count * 4:
            raise ProtocolError("invalid BUS_TRACE prefix, edge count, or payload size")
        prefix = data[24:24 + prefix_len]
        edges = list(struct.unpack(f"<{count}I", data[24 + prefix_len:]))
        if any(edge > duration for edge in edges) or any(a >= b for a, b in zip(edges, edges[1:])):
            raise ProtocolError("BUS_TRACE edges must increase strictly within capture duration")
        result = {
            "version": version, "flags": flags,
            "captured": bool(flags & 1) and initial in (0, 1),
            "edge_overflow": bool(flags & 2), "prefix_truncated": bool(flags & 4),
            "tx_complete": bool(flags & 8), "initial_level": initial,
            "tx_prefix_hex": prefix.hex(" "), "total_tx_len": total_len,
            "edge_count": count, "cpu_hz": cpu_hz, "baud": baud,
            "duration_cycles": duration, "max_sample_gap_cycles": gap,
            "edges_cycles": edges,
            "edge_times_us": [edge * 1000000 / cpu_hz for edge in edges] if cpu_hz else None,
            "duration_us": duration * 1000000 / cpu_hz if cpu_hz else None,
            "max_sample_gap_us": gap * 1000000 / cpu_hz if cpu_hz else None,
            "measurement": "GPIO 数字采样；不是模拟电压测量或精确示波器波形",
        }
        result["analysis"] = analyze_trace(result)
        return result

    def arm(self) -> None:
        # ARM itself never enables servo torque or issues a movement command.
        data = self.request(ARM, b"ARM!")
        if data:
            raise ProtocolError("unexpected ARM response data")
        self._armed = True

    def keepalive(self) -> None:
        data = self.request(KEEPALIVE)
        if data:
            raise ProtocolError("unexpected KEEPALIVE response data")

    def disarm(self) -> dict[str, bool]:
        try:
            data = self.request(DISARM)
            if data:  # OK and no data: the torque-off sent
                raise ProtocolError("unexpected DISARM result; torque-off is not confirmed")
            return {"torque_off_sent": True, "physically_verified": False}
        finally:
            self._armed = False

    @contextmanager
    def armed_session(self):
        """Explicit write session, always attempts DISARM even after an exception."""
        original_error = None
        try:
            self.arm()
            yield self
        except BaseException as exc:
            original_error = exc
            raise
        finally:
            try:
                self.disarm()
            except BaseException as cleanup_error:
                if original_error is None:
                    raise
                if hasattr(original_error, "add_note"):
                    original_error.add_note(f"DISARM also failed: {cleanup_error}")

    def transact(self, packet: bytes, *, expect_reply: bool = True, timeout_ms: int = 20,
                 allow_write: bool = False, allow_motion: bool = False) -> bytes:
        """Exchange one packet. No retries, torque-enable, or background keepalive.

        Only PING, READ and a single torque-off write are allowed by default.
        Other writes need an armed session plus allow_write. Any write outside
        ID/gains/EEPROM-lock also needs allow_motion, conservatively.
        """
        if type(expect_reply) is not bool or type(allow_write) is not bool or type(allow_motion) is not bool:
            raise ValueError("expect_reply/allow_write/allow_motion must be booleans")
        if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or not 1 <= timeout_ms <= 50:
            raise ValueError("timeout_ms must be 1..50")
        servo_id, instruction, params = parse_servo_packet(packet)
        if expect_reply and servo_id == 254:
            raise ValueError("broadcast packets cannot request a reply")
        ping = instruction == 1 and not params and servo_id != 254
        read = instruction == 2 and len(params) == 2 and servo_id != 254
        if instruction == 2 and (not read or not 1 <= params[1] <= 253 or sum(params) > 256):
            raise ValueError("READ needs a unicast ID, valid address and count 1..253")
        torque_off = instruction == 3 and params == b"\x28\x00"
        if not (ping or read or torque_off):
            if not allow_write:
                raise BridgeError("write refused locally: explicit allow_write=True is required")
            if not self._armed:
                raise BridgeError("write refused locally: use an explicit armed_session")
            # Only these narrow writes are known not to command movement.
            configuration = instruction == 3 and (
                (len(params) == 2 and params[0] in (5, 21, 22, 55))
                or (len(params) == 3 and params[0] == 21)
            )
            if not configuration and not allow_motion:
                raise BridgeError("possible motion refused locally: explicit allow_motion=True is required")
        payload = struct.pack("<BH", int(expect_reply), timeout_ms) + packet
        data = self.request(EXCHANGE, payload)
        if not expect_reply:
            if data:
                raise ProtocolError("unexpected servo reply for no-reply exchange")
            return b""
        reply_id, status, values = parse_servo_packet(data)
        if reply_id != servo_id:
            raise ProtocolError(f"servo response ID {reply_id} differs from requested {servo_id}")
        if status:
            raise ServoStatusError(reply_id, status)
        if ping and values:
            raise ProtocolError("PING returned unexpected parameters")
        if read and len(values) != params[1]:
            raise ProtocolError("READ returned incorrect register count")
        return data

    def ping(self, servo_id: int) -> None:
        _servo_id(servo_id)
        self.transact(servo_packet(servo_id, 1))

    def read(self, servo_id: int, address: int, count: int) -> bytes:
        _servo_id(servo_id)
        _u8(address, "register address")
        if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 253 or address + count > 256:
            raise ValueError("register count must be 1..253 and address + count <= 256")
        reply = self.transact(servo_packet(servo_id, 2, bytes((address, count))))
        return parse_servo_packet(reply)[2]

    def scan(self, ids=DEFAULT_IDS) -> ScanResult:
        ids = tuple(ids)
        if not ids or len(ids) > 254 or len(set(ids)) != len(ids):
            raise ValueError("scan needs 1..254 distinct servo IDs")
        for servo_id in ids:
            _servo_id(servo_id)
        result = ScanResult()
        for servo_id in ids:
            try:
                self.ping(servo_id)
                result.online.append(servo_id)
            except BridgeStatusError as exc:
                if exc.because("SERVO_SILENT"):
                    result.missing.append(servo_id)
                elif exc.status == NOT_NOW:
                    raise  # Not a missing servo: the bus is somebody else's, or there is no lease.
                else:
                    result.errors[servo_id] = str(exc)
            except BridgeError as exc:
                result.errors[servo_id] = str(exc)
        return result

    def read_state(self, servo_id: int, *, include_raw_environment: bool = False) -> dict:
        gains = self.read(servo_id, 21, 2)
        result = {
            "requested_id": servo_id,
            "stored_id": self.read(servo_id, 5, 1)[0],
            "kp": gains[0], "kd": gains[1],
            "torque_raw": self.read(servo_id, 40, 1)[0],
            "position_raw": int.from_bytes(self.read(servo_id, 56, 2), "little"),
        }
        if include_raw_environment:
            raw = self.read(servo_id, 62, 2)
            result.update(voltage_register_raw=raw[0], temperature_register_raw=raw[1],
                          environment_units="unverified for this model; raw reference only")
        return result

    def torque_off(self, servo_id: int = 254) -> dict:
        _servo_id(servo_id, broadcast=True)
        self.transact(servo_packet(servo_id, 3, b"\x28\x00"), expect_reply=False)
        result = {"id": servo_id, "torque_off_sent": True, "physically_verified": False}
        if servo_id != 254:
            result["torque_register_raw"] = self.read(servo_id, 40, 1)[0]
        return result

    def close(self) -> None:
        if self._closed:
            return
        try:
            if self._armed:
                self.disarm()
        finally:
            self._closed = True
            self.transport.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class _LowLatencySerial:
    """pyserial read(n) waits for all n bytes until its timeout; return what has arrived."""

    def __init__(self, port):
        self.port = port

    def read(self, size: int) -> bytes:
        data = self.port.read(1)
        if data and size > 1:
            data += self.port.read(min(size - 1, self.port.in_waiting))
        return data

    def write(self, data: bytes) -> int:
        return self.port.write(data)

    def close(self) -> None:
        self.port.close()


def open_serial(port: str, baudrate: int = 115200) -> Transport:
    if not port:
        raise ValueError("an explicit USB/UART serial device path is required")
    try:
        import serial
    except ImportError as exc:
        raise BridgeError("install host dependencies: python3 -m pip install -r host/requirements.txt") from exc
    # No autodetection or probing other devices. exclusive=True prevents two
    # cooperating pyserial clients claiming the same POSIX tty simultaneously.
    # USB CDC ignores the rate; a real UART must match the firmware HOST_BAUD build.
    return _LowLatencySerial(serial.Serial(port=port, baudrate=baudrate, timeout=0.02,
                                           write_timeout=0.5, exclusive=True))


def _arg_id(value: str) -> int:
    try:
        return _servo_id(int(value, 10))
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def argument_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Oxbot Duck bridge client (not a raw URT-2 client)")
    parser.add_argument("--port", required=True, help="explicit USB/UART path, e.g. /dev/ttyACM0 or /dev/ttyS4")
    parser.add_argument("--baud", type=int, default=115200, help="UART rate; must match the firmware HOST_BAUD (USB ignores it)")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("info", help="who the board is and what it can do: firmware version, serial number, command table (INFO)")
    sub.add_parser("bus-diagnostics", help="read the servo bus hardware snapshot (BUS_DIAGNOSTICS); no ARM or servo packets")
    sub.add_parser("bus-trace", help="read the servo bus previous digital TX trace (BUS_TRACE); does not trigger a servo packet")
    sub.add_parser("imu", help="read chip-axis IMU snapshot; no ARM or servo packets")
    sub.add_parser("calibration", help="read joint calibration stored in firmware; no ARM or servo packets")
    sub.add_parser("rc", help="read onboard receiver channels and link statistics; no ARM or servo packets")
    scan = sub.add_parser("scan", help="PING only; never writes or enables torque")
    scan.add_argument("--ids", nargs="+", type=_arg_id, default=DEFAULT_IDS)
    state = sub.add_parser("read-state", help="read ID, gains, position and torque registers")
    state.add_argument("id", type=_arg_id)
    state.add_argument("--raw-environment", action="store_true", help="include raw registers 62/63; units not verified")
    stop = sub.add_parser("torque-off", help="send torque-off; never enables torque")
    target = stop.add_mutually_exclusive_group(required=True)
    target.add_argument("--id", type=_arg_id)
    target.add_argument("--all", action="store_true", help="broadcast to all physically connected servos")
    return parser


def main(argv=None, *, opener: Callable[[str, int], Transport] = open_serial) -> int:
    parser = argument_parser()
    args = parser.parse_args(argv)
    if args.command == "scan" and len(set(args.ids)) != len(args.ids):
        parser.error("scan IDs must be distinct")
    try:
        with BridgeClient(opener(args.port, args.baud)) as client:
            if args.command == "info":
                output = asdict(client.info())
                output["commands"] = {COMMAND_NAMES.get(number, str(number)): version
                                      for number, version in output["commands"].items()}
            elif args.command == "bus-diagnostics":
                output = client.bus_diagnostics()
            elif args.command == "bus-trace":
                output = client.bus_trace()
            elif args.command == "imu":
                output = client.imu()
            elif args.command == "calibration":
                output = client.calibration()
            elif args.command == "rc":
                output = client.rc()
            elif args.command == "scan":
                output = asdict(client.scan(args.ids))
            elif args.command == "read-state":
                output = client.read_state(args.id, include_raw_environment=args.raw_environment)
            else:
                output = client.torque_off(254 if args.all else args.id)
            print(json.dumps(output, ensure_ascii=False, indent=2))
            if args.command == "scan" and (output["missing"] or output["errors"]):
                return 2
            if args.command == "imu" and not output["usable"]:
                return 2
            if args.command == "rc" and not output["receiving"]:
                return 2
            return 0
    except (BridgeError, OSError, ValueError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
