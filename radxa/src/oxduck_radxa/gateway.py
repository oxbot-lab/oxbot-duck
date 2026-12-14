"""Unified RK3566 LAN (HTTP + WebSocket) & hardware gateway for the Oxbot Duck Dashboard.

Provides:
  - Frame-level `OX` protocol multiplexing to FLOW AIO45 (`/dev/ttyS4 @ 1.5 Mbaud`)
  - Seamless `Op.SOUND` emulation on the ReSpeaker 2-Mics Pi HAT V2.0 + `CueFollower`
  - Shared single-owner `IMX219` MJPEG live stream (`15 FPS`) and JPEG snapshot endpoint
  - Background `VL53L5CX` 4x4/8x8 ToF ranging worker
  - Dual-mic fan-denoised voice recording, WAV download, and speaker replay
  - `nmcli` Wi-Fi inspection/provisioning & mDNS (`_oxbot_duck._tcp.local.`) service discovery
"""
from __future__ import annotations

import asyncio
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse
import wave

from .aio45 import DEFAULT_UART_BAUD, DEFAULT_UART_PORT, open_serial_port
from .audio import AudioController, CueFollower, detect_alsa_card
from .camera import (
    AeControls,
    CameraCapture,
    SoftwareAutoExposure,
    apply_v4l2_ae_controls,
    compute_scene_luma,
    detect_rkisp_video_device,
    ensure_stable_sensor_mode,
    is_imx219_bound,
    rotate_jpeg_bytes,
)
from .mdns import MdnsResponder, discover_companions
from .protocol import (
    CUE_MOMENTS,
    CUE_TRACKS,
    DRIVE,
    FrameDecoder,
    INFO,
    INFO_HEAD_BYTES,
    INFO_VERSION,
    OK,
    ProtocolError,
    SLOTS,
    SOUND,
    STATUS,
    crc16,
    decode_cues,
    decode_info,
    decode_model_info,
    decode_status,
    encode_frame,
    status_of,
)
from .tof import (
    DEFAULT_TOF_ROTATION,
    TofFrame,
    TofSensor,
    TofTemporalFilter,
    detect_tof_i2c_bus,
    find_pin3_5_i2c_bus,
    normalize_rotation,
    probe_vl53l5cx,
)

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

SOUND_CUES_READ = 0x04
SOUND_CUES_SAVE = 0x05
CUE_TABLE_BYTES = 1 + SLOTS * len(CUE_MOMENTS) * CUE_TRACKS  # 226
MALFORMED = 32
VALUE = 33
WALKING = 64

# YX9100 / DFPlayer sub-commands used by `dashboard/src/modules/sound/protocol.ts`
AUDIO_CMD_PLAY_FILE = 0x0F
AUDIO_CMD_VOLUME = 0x06
AUDIO_CMD_RESET = 0x0C
AUDIO_CMD_STOP = 0x16
AUDIO_CMD_Q_DEVICES = 0x3F
AUDIO_CMD_ACK = 0x41
AUDIO_CMD_Q_STATE = 0x42
AUDIO_CMD_Q_VOLUME = 0x43
AUDIO_CMD_Q_USB_FILES = 0x47
AUDIO_CMD_Q_TF_FILES = 0x48
AUDIO_CMD_Q_FLASH_FILES = 0x49

SOUND_FLAG_R7 = 1
SOUND_FLAG_NO_CHECKSUM = 2
SOUND_FLAG_ACK = 4


def _read_first_line(path: str) -> str | None:
    p = Path(path)
    if not p.is_file():
        return None
    try:
        lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        return lines[0].strip() if lines else None
    except OSError:
        return None


def read_soc_metrics() -> dict:
    temp_c: float | None = None
    for z in sorted(Path("/sys/class/thermal").glob("thermal_zone*")):
        t = _read_first_line(str(z / "type"))
        if t and "soc" in t:
            raw = _read_first_line(str(z / "temp"))
            if raw and raw.lstrip("-").isdigit():
                temp_c = round(int(raw) / 1000.0, 1)
                break
    cpu_khz = _read_first_line("/sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq")
    npu_hz = _read_first_line("/sys/class/devfreq/fde40000.npu/cur_freq")
    uptime_s: float | None = None
    up_line = _read_first_line("/proc/uptime")
    if up_line:
        try:
            uptime_s = round(float(up_line.split()[0]), 1)
        except ValueError:
            pass
    return {
        "companion": "rk3566",
        "hostname": socket.gethostname(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "temp_c": temp_c,
        "cpu_mhz": int(cpu_khz) // 1000 if (cpu_khz and cpu_khz.isdigit()) else None,
        "npu_mhz": int(npu_hz) // 1_000_000 if (npu_hz and npu_hz.isdigit()) else None,
        "uptime_s": uptime_s,
    }


def list_lan_ipv4() -> list[str]:
    ips: list[str] = []
    if shutil.which("ip"):
        res = subprocess.run(["ip", "-4", "-o", "addr", "show"], capture_output=True, text=True)
        for line in res.stdout.splitlines():
            parts = line.split()
            if len(parts) >= 4:
                iface = parts[1]
                cidr = parts[3]
                ip = cidr.split("/")[0]
                if iface != "lo" and not ip.startswith("127."):
                    ips.append(ip)
    if not ips:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("192.168.1.1", 80))
                ips.append(s.getsockname()[0])
        except OSError:
            pass
    return ips


def encode_reply_frame(opcode: int, seq: int, status: int, body: bytes = b"") -> bytes:
    """Encode an `OX` reply frame (`opcode | 0x80`, payload = `[status, ...body]`)."""
    raw = bytes([status & 0xFF]) + bytes(body)
    resp_op = (opcode | 0x80) & 0xFF
    header_and_body = struct.pack("<2sBBHH", b"OX", 1, resp_op, seq & 0xFFFF, len(raw)) + raw
    return header_and_body + struct.pack("<H", crc16(header_and_body))


def encode_error_frame(opcode: int, seq: int, why: int) -> bytes:
    return encode_reply_frame(opcode, seq, status_of(why), bytes([why & 0xFF]))


def patch_info_with_sound(info_body: bytes, *, enable_sound: bool = True) -> bytes:
    """Set `commands[SOUND] = 1` in AIO45's `INFO` reply so the Dashboard Sound page unlocks."""
    if not enable_sound or len(info_body) < 3 or info_body[0] != INFO_VERSION:
        return info_body
    head, count = info_body[1], info_body[2]
    if head < INFO_HEAD_BYTES or len(info_body) < head + count:
        return info_body
    buf = bytearray(info_body)
    if count <= SOUND:
        extra = SOUND + 1 - count
        buf[2] = SOUND + 1
        # Insert extra command bytes right after existing command table
        buf[head + count : head + count] = bytes(extra)
    if buf[head + SOUND] == 0:
        buf[head + SOUND] = 1
    return bytes(buf)


def yx9100_frame(command: int, parameter: int, *, no_checksum: bool = False) -> bytes:
    body = [0xFF, 0x06, command & 0xFF, 0, (parameter >> 8) & 0xFF, parameter & 0xFF]
    if no_checksum:
        return bytes([0x7E, *body, 0xEF])
    chk = (-sum(body)) & 0xFFFF
    return bytes([0x7E, *body, (chk >> 8) & 0xFF, chk & 0xFF, 0xEF])


class ReSpeakerSoundEmulator:
    """Emulates `Op.SOUND` (YX9100 + motion cues) on RK3566's ReSpeaker 2-Mics Pi HAT V2.0."""

    def __init__(
        self,
        audio: AudioController,
        follower: CueFollower,
        *,
        state_path: Path | None = None,
    ) -> None:
        self.audio = audio
        self.follower = follower
        self.state_path = state_path or (Path.home() / ".config" / "oxduck-radxa" / "sound_state.json")
        self.muted = 0
        self.volume = 24  # 0..30 scale matching YX9100
        self.link_mask = 0x07
        self.cue_source = 0  # 0 = default, 1 = saved
        self.cues: list[dict[str, list[int]]] = [
            {m: [] for m in CUE_MOMENTS} for _ in range(SLOTS)
        ]
        self.cue_follower_enabled = True
        self._pending = bytearray()
        self._playing_until = 0.0
        self._models_cache: dict[int, dict] = {}
        self._load_state()
        self.apply_volume()

    def _load_state(self) -> None:
        if not self.state_path.is_file():
            return
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            self.muted = int(data.get("muted", 0)) & 1
            self.volume = max(0, min(30, int(data.get("volume", 24))))
            self.link_mask = int(data.get("link_mask", 7)) & 7
            self.cue_follower_enabled = bool(data.get("cue_follower_enabled", True))
            saved_cues = data.get("cues")
            if isinstance(saved_cues, list) and len(saved_cues) == SLOTS:
                self.cues = [
                    {m: [int(x) for x in slot_map.get(m, []) if int(x) > 0][:CUE_TRACKS] for m in CUE_MOMENTS}
                    for slot_map in saved_cues
                ]
                self.cue_source = 1
        except Exception:
            pass

    def _save_state(self) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.state_path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "muted": self.muted,
                        "volume": self.volume,
                        "link_mask": self.link_mask,
                        "cue_follower_enabled": self.cue_follower_enabled,
                        "cues": self.cues if self.cue_source == 1 else None,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            tmp.replace(self.state_path)
        except OSError:
            pass

    def apply_volume(self) -> None:
        if not self.audio.card:
            return
        if self.muted or self.volume <= 0:
            pcm_raw = 0
        else:
            # Map 1..30 smoothly onto TLV320AIC3104 PCM 76..124 (-25.5 dB .. -1.5 dB)
            pcm_raw = int(round(76 + (self.volume / 30.0) * (124 - 76)))
        self.audio.configure_mixer(pcm_raw=pcm_raw, line_raw=7)

    def sync_models(self, models: dict[int, dict]) -> None:
        self._models_cache = dict(models)
        self.follower.configure_from_models(
            self._models_cache,
            explicit_cues=self.cues if self.cue_source == 1 else None,
        )

    def encode_cues_reply(self) -> bytes:
        out = bytearray([self.cue_source & 0xFF])
        source_cues = self.cues
        for slot in range(SLOTS):
            for moment in CUE_MOMENTS:
                tracks = list(source_cues[slot].get(moment, []))[:CUE_TRACKS]
                tracks += [0] * (CUE_TRACKS - len(tracks))
                out.extend(t & 0xFF for t in tracks)
        return bytes(out)

    def _push_answer(self, cmd: int, param: int) -> None:
        self._pending.extend(yx9100_frame(cmd, param))
        if len(self._pending) > 32:
            del self._pending[:-32]

    def count_tracks(self) -> int:
        if not self.audio.sounds_dir.is_dir():
            return 0
        seen = {
            p.stem.upper()
            for p in self.audio.sounds_dir.iterdir()
            if p.suffix.lower() == ".mp3"
        }
        return len(seen)

    def handle_sound_opcode(self, payload: bytes, *, is_limp: bool = True) -> tuple[int, bytes]:
        """Process an `Op.SOUND` payload; returns `(why, reply_body)` where `why == 0` is OK."""
        now = time.monotonic()
        # 1) Motion cue table read / save (0x04 / 0x05)
        if len(payload) == 1 and payload[0] == SOUND_CUES_READ:
            return 0, self.encode_cues_reply()
        if len(payload) == CUE_TABLE_BYTES and payload[0] == SOUND_CUES_SAVE:
            if not is_limp:
                return WALKING, b""
            parsed = decode_cues(bytes([1]) + payload[1:])
            # Slot 0 (walk) must remain all zeros per firmware `actions.c`
            if any(parsed["cues"][0][m] for m in CUE_MOMENTS):
                return VALUE, b""
            self.cues = parsed["cues"]
            self.cue_source = 1
            self.follower.configure_from_models(self._models_cache, explicit_cues=self.cues)
            self._save_state()
            return 0, self.encode_cues_reply()

        # 2) Preferences (0x00 read / 0x01 save: [muted, volume]) & link notice mask (0x02 / 0x03)
        if len(payload) == 1 and payload[0] == 0:
            return 0, bytes([self.muted, self.volume])
        if len(payload) == 3 and payload[0] == 1:
            if payload[1] > 1 or payload[2] > 30:
                return VALUE, b""
            if not is_limp:
                return WALKING, b""
            self.muted = payload[1]
            self.volume = payload[2]
            self.apply_volume()
            self._save_state()
            return 0, bytes([self.muted, self.volume])
        if len(payload) == 1 and payload[0] == 2:
            return 0, bytes([self.link_mask])
        if len(payload) == 2 and payload[0] == 3:
            if payload[1] > 7:
                return VALUE, b""
            if not is_limp:
                return WALKING, b""
            self.link_mask = payload[1]
            self._save_state()
            return 0, bytes([self.link_mask])

        # 3) YX9100 passthrough collect (len == 0) or 4-byte command
        if len(payload) == 0:
            out = bytes(self._pending)
            self._pending.clear()
            return 0, out
        if len(payload) != 4:
            return MALFORMED, b""
        cmd, param, flags = struct.unpack("<BHB", payload)
        if flags & ~(SOUND_FLAG_R7 | SOUND_FLAG_NO_CHECKSUM | SOUND_FLAG_ACK):
            return VALUE, b""
        if flags & SOUND_FLAG_ACK:
            self._push_answer(AUDIO_CMD_ACK, 0)

        if cmd == AUDIO_CMD_PLAY_FILE:
            folder = (param >> 8) & 0xFF
            track = param & 0xFF
            if folder == 1 and 1 <= track <= 255 and self.audio.track_path(track).is_file():
                if not self.muted:
                    self.audio.play_track(track, blocking=False)
                self._playing_until = now + 2.0
            else:
                self._push_answer(0x40, 6)
        elif cmd == AUDIO_CMD_VOLUME:
            self.volume = max(0, min(30, param))
            self.apply_volume()
            self._save_state()
        elif cmd == AUDIO_CMD_STOP:
            self.audio.stop()
            self._playing_until = 0.0
        elif cmd == AUDIO_CMD_RESET:
            self.audio.stop()
            self._playing_until = 0.0
            self.volume = 24
            self.muted = 0
            self.apply_volume()
        elif cmd == AUDIO_CMD_Q_DEVICES:
            self._push_answer(cmd, 0x08)  # Flash online
        elif cmd == AUDIO_CMD_Q_STATE:
            playing = 1 if (now < self._playing_until) else 0
            self._push_answer(cmd, playing)
        elif cmd == AUDIO_CMD_Q_VOLUME:
            self._push_answer(cmd, self.volume)
        elif cmd in (AUDIO_CMD_Q_USB_FILES, AUDIO_CMD_Q_TF_FILES):
            self._push_answer(cmd, 0)
        elif cmd == AUDIO_CMD_Q_FLASH_FILES:
            self._push_answer(cmd, self.count_tracks())

        return 0, b""


class UartMultiplexer:
    """Thread-safe frame multiplexer bridging LAN/BLE `OX` clients to `/dev/ttyS4 @ 1.5 Mbaud`."""

    def __init__(
        self,
        *,
        port: str = DEFAULT_UART_PORT,
        baud: int = DEFAULT_UART_BAUD,
        timeout: float = 1.0,
        sound_emulator: ReSpeakerSoundEmulator | None = None,
    ) -> None:
        self.port = port
        self.baud = baud
        self.timeout = timeout
        self.sound = sound_emulator
        self._lock = threading.Lock()
        self._transport = None
        self._decoder = FrameDecoder()
        self._wire_seq = 0
        self.requests_ok = 0
        self.requests_err = 0
        self.last_rtt_ms: float | None = None
        self.last_status: dict | None = None
        self.last_status_at: float = 0.0
        self.last_serial: str = ""
        self._models_loaded = False

    def _ensure_open(self):
        if self._transport is None:
            self._transport = open_serial_port(self.port, self.baud, timeout=0.04)
            self._decoder = FrameDecoder()
        return self._transport

    def close(self) -> None:
        with self._lock:
            if self._transport is not None:
                try:
                    self._transport.close()
                except Exception:
                    pass
                self._transport = None

    def _exchange_locked(self, opcode: int, payload: bytes) -> tuple[int, bytes] | None:
        t0 = time.monotonic()
        op_timeout = 12.0 if opcode in (12, 14, 15, 16) else self.timeout
        for attempt in range(2):
            try:
                tr = self._ensure_open()
                self._wire_seq = (self._wire_seq + 1) & 0xFFFF
                wseq = self._wire_seq
                pkt = encode_frame(opcode, wseq, payload)
                if tr.write(pkt) != len(pkt):
                    raise OSError("short UART write")
                deadline = time.monotonic() + op_timeout
                while time.monotonic() < deadline:
                    try:
                        frm = self._decoder.pop()
                    except ProtocolError:
                        # The decoder consumed the damaged packet. Another reply may
                        # already be buffered. A serial framing error should only
                        # cost this request its deadline, never the WebSocket.
                        continue
                    if frm is None:
                        chunk = tr.read(1024)
                        if chunk:
                            self._decoder.feed(chunk)
                        continue
                    if frm.seq != wseq:
                        continue
                    if frm.opcode != ((opcode | 0x80) & 0xFF) or not frm.payload:
                        return None
                    self.requests_ok += 1
                    self.last_rtt_ms = round((time.monotonic() - t0) * 1000.0, 2)
                    return frm.payload[0], frm.payload[1:]
                # Timeout on first attempt: if port existed, do not double-send non-idempotent opcodes
                self.requests_err += 1
                return None
            except OSError:
                if self._transport is not None:
                    try:
                        self._transport.close()
                    except Exception:
                        pass
                    self._transport = None
                if attempt == 1:
                    self.requests_err += 1
                    return None
        return None

    def _observe_status(self, status_bytes: bytes) -> None:
        try:
            st = decode_status(status_bytes)
            self.last_status = st
            self.last_status_at = time.monotonic()
            if self.sound is not None and self.sound.cue_follower_enabled and not self.sound.muted:
                self.sound.follower.update(st)
        except Exception:
            pass

    def handle_raw_frame(self, opcode: int, client_seq: int, payload: bytes) -> bytes | None:
        """Route one decoded `OX` request frame and return the raw `OX` reply bytes (or None on UART timeout)."""
        if opcode == SOUND:
            if self.sound is None or not self.sound.audio.card:
                return encode_error_frame(opcode, client_seq, 16)  # WHY_ABSENT -> NO_COMMAND
            is_limp = True
            if self.last_status is not None:
                is_limp = int(self.last_status.get("state", 1)) in (0, 1, 4, 7)
            why, body = self.sound.handle_sound_opcode(payload, is_limp=is_limp)
            if why != 0:
                return encode_error_frame(opcode, client_seq, why)
            return encode_reply_frame(opcode, client_seq, OK, body)

        with self._lock:
            res = self._exchange_locked(opcode, payload)

        if res is None:
            return None
        reply_status, body = res
        if reply_status == OK:
            if opcode == INFO:
                try:
                    parsed_info = decode_info(body)
                    if parsed_info.serial:
                        self.last_serial = parsed_info.serial
                except Exception:
                    pass
                if self.sound is not None and self.sound.audio.card:
                    body = patch_info_with_sound(body, enable_sound=True)
            elif opcode in (STATUS, DRIVE):
                self._observe_status(body)
            elif opcode == 15 and len(payload) == 2 and payload[0] == 0:  # MODELS_READ
                try:
                    minfo = decode_model_info(body)
                    slot = payload[1]
                    if self.sound is not None and 1 <= slot < SLOTS:
                        merged = dict(self.sound._models_cache)
                        if minfo["slot_state"] == 1:
                            merged[slot] = minfo
                        else:
                            merged.pop(slot, None)
                        self.sound.sync_models(merged)
                except Exception:
                    pass
        return encode_reply_frame(opcode, client_seq, reply_status, body)

    def poll_idle_status_for_cues(self) -> None:
        """Poll `STATUS` when no browser client has polled in the last 120 ms so duck calls stay active."""
        if time.monotonic() - self.last_status_at < 0.12:
            return
        if not Path(self.port).exists():
            return
        with self._lock:
            res = self._exchange_locked(STATUS, b"")
        if res is not None and res[0] == OK:
            self._observe_status(res[1])


class CameraStreamManager:
    """Single-owner V4L2 `rkisp_mainpath` MJPEG live streamer & JPEG snapshotter."""

    def __init__(self, device: str | None = None, *, rotation: int = 90) -> None:
        self.capture = CameraCapture(device=device)
        self.rotation = normalize_rotation(rotation, fallback=90)
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._proc: subprocess.Popen[bytes] | None = None
        self._latest_jpeg: bytes | None = None
        self._frame_seq = 0
        self._viewers = 0
        self._last_viewer_at = 0.0
        self._stop_flag = False

    def set_rotation(self, degrees: int) -> int:
        with self._lock:
            self.rotation = normalize_rotation(degrees, fallback=90)
            return self.rotation

    @property
    def is_streaming(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _ensure_started_locked(self, width: int = 640, height: int = 480, fps: int = 15) -> None:
        if self.is_streaming:
            return
        if not self.capture.is_available() or not shutil.which("gst-launch-1.0"):
            raise RuntimeError("IMX219 camera or gst-launch-1.0 is not available")
        self._stop_flag = False
        self._latest_jpeg = None
        ensure_stable_sensor_mode()
        ae_dir = Path("/dev/shm") if Path("/dev/shm").is_dir() else Path(tempfile.gettempdir())
        ae_path = ae_dir / "oxduck_ae.nv12"
        ae_path.unlink(missing_ok=True)
        apply_v4l2_ae_controls(self.capture.device, AeControls(exposure=650, analogue_gain=1024, gain=256))
        cmd = [
            "gst-launch-1.0",
            "-q",
            "v4l2src",
            f"device={self.capture.device}",
            "!",
            f"video/x-raw,format=NV12,width={width},height={height},framerate={fps}/1",
            "!",
            "tee",
            "name=t",
            "t.",
            "!",
            "queue",
            "leaky=downstream",
            "max-size-buffers=2",
            "!",
            "jpegenc",
            "quality=78",
            "!",
            "fdsink",
            "fd=1",
            "sync=false",
            "t.",
            "!",
            "queue",
            "leaky=downstream",
            "max-size-buffers=1",
            "!",
            "videorate",
            "!",
            "video/x-raw,framerate=2/1",
            "!",
            "videoscale",
            "!",
            "video/x-raw,format=NV12,width=64,height=48",
            "!",
            "multifilesink",
            f"location={ae_path}",
            "max-files=1",
        ]
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        threading.Thread(target=self._reader_loop, args=(self._proc,), daemon=True).start()
        threading.Thread(target=self._ae_loop, args=(self._proc, ae_path), daemon=True).start()

    def _ae_loop(self, proc: subprocess.Popen[bytes], ae_path: Path) -> None:
        """500 ms highlight-trimmed software auto-exposure loop while GStreamer is active."""
        ae = SoftwareAutoExposure(exposure=650, analogue_gain=1024)
        quiet_ticks = 0
        last_mtime = 0.0
        # Re-seed right after rkaiq_3A_server's one-shot stream-start hook completes
        time.sleep(0.45)
        if proc.poll() is None:
            apply_v4l2_ae_controls(self.capture.device, ae.current_controls())
        while proc.poll() is None:
            time.sleep(0.5)
            if proc.poll() is not None:
                break
            try:
                st = ae_path.stat()
                if st.st_size < 64 * 48 or st.st_mtime == last_mtime:
                    continue
                last_mtime = st.st_mtime
                raw = ae_path.read_bytes()
            except OSError:
                continue
            if len(raw) < 64 * 48:
                continue
            luma = compute_scene_luma(raw[: 64 * 48])
            nxt = ae.step(luma)
            if nxt is None:
                quiet_ticks += 1
                if quiet_ticks >= 20:
                    quiet_ticks = 0
                    apply_v4l2_ae_controls(self.capture.device, ae.current_controls())
                continue
            quiet_ticks = 0
            apply_v4l2_ae_controls(self.capture.device, nxt)

    def _reader_loop(self, proc: subprocess.Popen[bytes]) -> None:
        buf = bytearray()
        out = proc.stdout
        if out is None:
            return
        try:
            while True:
                chunk = out.read(16384)
                if not chunk:
                    break
                buf.extend(chunk)
                while True:
                    soi = buf.find(b"\xff\xd8")
                    if soi < 0:
                        buf.clear()
                        break
                    if soi > 0:
                        del buf[:soi]
                    eoi = buf.find(b"\xff\xd9", 2)
                    if eoi < 0:
                        if len(buf) > 2_000_000:
                            buf.clear()
                        break
                    jpeg = bytes(buf[: eoi + 2])
                    del buf[: eoi + 2]
                    with self._cond:
                        self._latest_jpeg = jpeg
                        self._frame_seq += 1
                        self._cond.notify_all()
                        if self._viewers <= 0 and (time.monotonic() - self._last_viewer_at) > 3.0:
                            proc.terminate()
                            return
        finally:
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            with self._cond:
                self._cond.notify_all()

    def add_viewer(self) -> int:
        with self._cond:
            was_streaming = self.is_streaming and self._latest_jpeg is not None
            self._viewers += 1
            self._last_viewer_at = time.monotonic()
            self._ensure_started_locked()
            return max(-1, self._frame_seq - 1) if was_streaming else self._frame_seq

    def remove_viewer(self) -> None:
        with self._cond:
            self._viewers = max(0, self._viewers - 1)
            self._last_viewer_at = time.monotonic()
            if self._viewers == 0 and self._proc is not None:
                proc = self._proc
                threading.Timer(3.5, self._idle_reap, args=(proc,)).start()

    def _idle_reap(self, proc: subprocess.Popen[bytes]) -> None:
        with self._cond:
            should_kill = (
                self._viewers <= 0
                and self._proc is proc
                and (time.monotonic() - self._last_viewer_at) >= 3.0
            )
            if should_kill:
                self._proc = None
        if should_kill and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def reset_pipeline(self) -> None:
        """Force-restart a stalled GStreamer pipeline if no frames arrived."""
        with self._cond:
            proc = self._proc
            self._proc = None
            self._latest_jpeg = None
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass

    def wait_next_frame(self, after_seq: int, timeout: float = 1.2) -> tuple[int, bytes | None]:
        with self._cond:
            if self._frame_seq == after_seq:
                self._cond.wait(timeout=timeout)
            if self._frame_seq == after_seq:
                return self._frame_seq, None
            return self._frame_seq, self._latest_jpeg

    def snapshot_jpeg(
        self,
        *,
        width: int = 1280,
        height: int = 960,
        apply_rotation: bool = False,
    ) -> bytes:
        with self._cond:
            rot = self.rotation
            if self.is_streaming and self._latest_jpeg is not None:
                raw = self._latest_jpeg
                return rotate_jpeg_bytes(raw, rot) if apply_rotation else raw
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        try:
            self.capture.capture_jpeg(tmp_path, width=width, height=height, warmup_frames=5)
            raw = tmp_path.read_bytes()
            return rotate_jpeg_bytes(raw, rot) if apply_rotation else raw
        finally:
            tmp_path.unlink(missing_ok=True)

    def stop(self) -> None:
        with self._cond:
            self._viewers = 0
            proc = self._proc
            self._proc = None
        if proc is not None and proc.poll() is None:
            proc.terminate()


class TofManager:
    """Background `VL53L5CX` ranging thread with cached latest 4x4/8x8 frame."""

    def __init__(self, *, rotation: int = DEFAULT_TOF_ROTATION) -> None:
        self._lock = threading.Lock()
        self.enabled = False
        self.resolution = 4
        self.hz = 15
        self.rotation = normalize_rotation(rotation)
        self.error: str | None = None
        self._latest: TofFrame | None = None
        self._latest_at: float = 0.0
        self._thread: threading.Thread | None = None
        self._stop_ev = threading.Event()

    def set_rotation(self, degrees: int) -> int:
        with self._lock:
            self.rotation = normalize_rotation(degrees)
            return self.rotation

    def status_dict(self) -> dict:
        bus = detect_tof_i2c_bus()
        with self._lock:
            ranging = self.enabled and self._thread is not None and self._thread.is_alive()
            frame = self._latest
            frame_at = self._latest_at
            err = self.error
            res = self.resolution
            hz = self.hz
            rot = self.rotation
        if ranging:
            alive, detail = True, f"VL53L5CX ranging {res}x{res} @ {hz} Hz on i2c-{bus}"
        elif Path(f"/dev/i2c-{bus}").exists():
            alive, detail = probe_vl53l5cx(bus)
        else:
            alive, detail = False, f"/dev/i2c-{bus} not present"

        frame_dict = None
        if frame is not None:
            oriented = frame.rotated(rot)
            frame_dict = {
                "resolution": oriented.resolution,
                "rotation": rot,
                "distances_mm": oriented.distances_mm,
                "statuses": oriented.statuses,
                "nearest_mm": oriented.nearest_mm(center_only=True),
                "min_any_mm": oriented.nearest_mm(center_only=False),
                "obstacle_ahead": oriented.obstacle_ahead(220),
                "age_ms": round((time.monotonic() - frame_at) * 1000.0, 1),
            }
        return {
            "bus": bus,
            "alive": alive,
            "detail": detail,
            "ranging": ranging,
            "resolution": res,
            "hz": hz,
            "rotation": rot,
            "error": err,
            "frame": frame_dict,
        }

    def configure(
        self,
        *,
        enabled: bool,
        resolution: int = 4,
        hz: int = 15,
        rotation: int | None = None,
    ) -> dict:
        if resolution not in (4, 8):
            resolution = 4
        hz = max(1, min(30 if resolution == 4 else 15, int(hz)))
        with self._lock:
            if rotation is not None:
                self.rotation = normalize_rotation(rotation)
            already_running = (
                self.enabled
                and self._thread is not None
                and self._thread.is_alive()
            )
            same_stream = (
                enabled == already_running
                and resolution == self.resolution
                and hz == self.hz
            )
            prev_res = self.resolution
        if same_stream and (enabled or not already_running):
            return self.status_dict()
        self.stop()
        with self._lock:
            if not enabled or resolution != prev_res:
                self._latest = None
                self._latest_at = 0.0
            self.resolution = resolution
            self.hz = hz
            self.error = None
            self.enabled = enabled
        if enabled:
            self._stop_ev.clear()
            th = threading.Thread(target=self._worker, args=(resolution, hz), daemon=True)
            self._thread = th
            th.start()
        return self.status_dict()

    def stop(self) -> None:
        self._stop_ev.set()
        th = self._thread
        if th is not None and th.is_alive():
            th.join(timeout=2.5)
        self._thread = None
        with self._lock:
            self.enabled = False

    def _worker(self, resolution: int, hz: int) -> None:
        stabilizer = TofTemporalFilter(window=3)
        try:
            with TofSensor(resolution=resolution, hz=hz) as sensor:
                while not self._stop_ev.is_set():
                    try:
                        raw_frm = sensor.read_frame(timeout=0.8)
                        frm = stabilizer.push(raw_frm)
                        with self._lock:
                            self._latest = frm
                            self._latest_at = time.monotonic()
                            self.error = None
                    except TimeoutError:
                        continue
        except Exception as exc:
            with self._lock:
                self.error = str(exc)
                self.enabled = False


class WifiManager:
    """`nmcli` Wi-Fi status, scan, and connection helper for RK3566."""

    @staticmethod
    def available(sys_net: Path = Path("/sys/class/net")) -> bool:
        return bool(shutil.which("nmcli")) and any(
            (interface / "wireless").is_dir() or (interface / "phy80211").is_dir()
            for interface in sys_net.glob("*")
        )

    @staticmethod
    def status() -> dict:
        ips = list_lan_ipv4()
        ssid = None
        signal = None
        available = WifiManager.available()
        if available:
            res = subprocess.run(
                ["nmcli", "-t", "-f", "ACTIVE,SSID,SIGNAL", "dev", "wifi"],
                capture_output=True,
                text=True,
            )
            for line in res.stdout.splitlines():
                if line.startswith("yes:"):
                    parts = line.split(":")
                    if len(parts) >= 3:
                        ssid = parts[1]
                        signal = int(parts[2]) if parts[2].isdigit() else None
                        break
        return {
            "available": available,
            "ssid": ssid,
            "signal": signal,
            "ips": ips,
            "hostname": socket.gethostname(),
        }

    @staticmethod
    def scan() -> list[dict]:
        if not shutil.which("nmcli"):
            return []
        res = subprocess.run(
            ["nmcli", "-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "dev", "wifi", "list", "--rescan", "auto"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        seen: dict[str, dict] = {}
        for line in res.stdout.splitlines():
            parts = line.split(":")
            if len(parts) < 4:
                continue
            in_use = parts[0].strip() == "*"
            ssid = parts[1].strip()
            if not ssid:
                continue
            sig = int(parts[2]) if parts[2].isdigit() else 0
            sec = parts[3].strip()
            prev = seen.get(ssid)
            if prev is None or in_use or sig > prev["signal"]:
                seen[ssid] = {"ssid": ssid, "signal": sig, "security": sec, "active": in_use}
        return sorted(seen.values(), key=lambda x: (not x["active"], -x["signal"]))[:25]

    @staticmethod
    def connect(ssid: str, password: str = "") -> dict:
        if not ssid.strip():
            raise ValueError("SSID cannot be empty")
        if not shutil.which("nmcli"):
            raise RuntimeError("nmcli is not available")
        cmd = ["sudo", "-n", "nmcli", "dev", "wifi", "connect", ssid.strip()]
        if password:
            cmd += ["password", password]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
        if res.returncode != 0:
            raise RuntimeError((res.stderr or res.stdout).strip() or "nmcli connect failed")
        time.sleep(1.0)
        return WifiManager.status()


class CompanionApi:
    """Shared hardware RPC layer consumed by both HTTP REST endpoints and BLE `0xABF5`."""

    def __init__(
        self,
        mux: UartMultiplexer,
        sound: ReSpeakerSoundEmulator,
        camera: CameraStreamManager,
        tof: TofManager,
        *,
        http_port: int = 8080,
        perception_state_path: Path | None = None,
    ) -> None:
        self.mux = mux
        self.sound = sound
        self.camera = camera
        self.tof = tof
        self.http_port = http_port
        self.perception_state_path = perception_state_path or (
            Path.home() / ".config" / "oxduck-radxa" / "perception_state.json"
        )
        self.ble_active = False
        self.ble_name = "Oxbot Duck RK3566"
        self._rec_lock = threading.Lock()
        self.recording_busy = False
        self.last_recording_path = Path(tempfile.gettempdir()) / "oxduck_dashboard_mic.wav"
        self.last_recording_meta: dict | None = None
        self._load_perception_state()

    def _load_perception_state(self) -> None:
        if not self.perception_state_path.is_file():
            return
        try:
            data = json.loads(self.perception_state_path.read_text(encoding="utf-8"))
            if "camera_rotation" in data:
                self.camera.set_rotation(int(data["camera_rotation"]))
            if "tof_rotation" in data:
                self.tof.set_rotation(int(data["tof_rotation"]))
        except Exception:
            pass

    def _save_perception_state(self) -> None:
        try:
            self.perception_state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.perception_state_path.with_suffix(".tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "camera_rotation": self.camera.rotation,
                        "tof_rotation": self.tof.rotation,
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            tmp.replace(self.perception_state_path)
        except OSError:
            pass

    def self_discovery_entry(self) -> dict:
        host = socket.gethostname()
        ips = list_lan_ipv4()
        primary_ip = ips[0] if ips else f"{host}.local"
        return {
            "hostname": host,
            "mdns_host": f"{host}.local",
            "ip": primary_ip,
            "ips": ips,
            "port": self.http_port,
            "endpoint": f"{primary_ip}:{self.http_port}",
            "mdns_endpoint": f"{host}.local:{self.http_port}",
            "serial": self.mux.last_serial[-8:] if self.mux.last_serial else "",
            "source": "local",
            "self": True,
        }

    def discover(self) -> dict:
        return {
            "devices": discover_companions(
                timeout=0.45,
                self_entry=self.self_discovery_entry(),
                probe_usb_direct=False,
            )
        }

    def health(self) -> dict:
        soc = read_soc_metrics()
        wifi = WifiManager.status()
        sw_i2c = find_pin3_5_i2c_bus()
        return {
            "system": {
                **soc,
                "ips": wifi["ips"],
                "wifi_ssid": wifi["ssid"],
                "wifi_signal": wifi["signal"],
                "wifi_available": wifi["available"],
                "http_port": self.http_port,
                "ble_active": self.ble_active,
                "ble_name": self.ble_name,
            },
            "uart": {
                "port": self.mux.port,
                "baud": self.mux.baud,
                "node_exists": Path(self.mux.port).exists(),
                "connected": self.mux.last_status is not None and (time.monotonic() - self.mux.last_status_at) < 5.0,
                "rtt_ms": self.mux.last_rtt_ms,
                "requests_ok": self.mux.requests_ok,
                "requests_err": self.mux.requests_err,
            },
            "camera": {
                "bound": is_imx219_bound(),
                "device": self.camera.capture.device,
                "available": self.camera.capture.is_available(),
                "streaming": self.camera.is_streaming,
                "rotation": self.camera.rotation,
            },
            "tof": self.tof.status_dict(),
            "audio": {
                "available": bool(detect_alsa_card()),
                "card": self.sound.audio.card,
                "sounds_dir": str(self.sound.audio.sounds_dir),
                "track_count": self.sound.count_tracks(),
                "volume": self.sound.volume,
                "muted": bool(self.sound.muted),
                "cue_follower": self.sound.cue_follower_enabled,
                "recording_busy": self.recording_busy,
                "last_recording": self.last_recording_meta,
            },
            "i2c": {
                "pin3_5_bus": sw_i2c,
                "fusb302_bound": Path("/sys/bus/i2c/devices/3-0022").exists(),
            },
        }

    def record_mic(self, *, seconds: float = 4.0, auto_replay: bool = False) -> dict:
        seconds = max(1.0, min(12.0, float(seconds)))
        if not self._rec_lock.acquire(blocking=False):
            raise RuntimeError("microphone recording is already in progress")
        self.recording_busy = True
        try:
            self.sound.apply_volume()
            out = self.sound.audio.record_wav(
                self.last_recording_path,
                seconds=seconds,
                rate=16000,
                channels=2,
                suppress_fan_noise=True,
            )
            with wave.open(str(out), "rb") as w:
                sr = w.getframerate()
                ch = w.getnchannels()
                nframes = w.getnframes()
                raw = w.readframes(nframes)
            import math as _math

            samples = struct.unpack(f"<{len(raw) // 2}h", raw)
            left = samples[0::ch] if ch > 1 else samples
            rms = _math.sqrt(sum(x * x for x in left) / max(1, len(left)))
            pk = max((abs(x) for x in left), default=1)
            rms_db = round(20.0 * _math.log10(max(rms, 1.0) / 32768.0), 1)
            pk_db = round(20.0 * _math.log10(max(pk, 1.0) / 32768.0), 1)
            meta = {
                "duration_s": round(nframes / max(1, sr), 2),
                "rms_dbfs": rms_db,
                "peak_dbfs": pk_db,
                "size_bytes": out.stat().st_size,
                "recorded_at": int(time.time()),
            }
            self.last_recording_meta = meta
            if auto_replay:
                self.sound.audio.play_file(out, blocking=False)
            return meta
        finally:
            self.recording_busy = False
            self._rec_lock.release()

    def replay_mic(self) -> bool:
        if not self.last_recording_path.is_file():
            raise RuntimeError("no microphone recording available yet")
        self.sound.apply_volume()
        return self.sound.audio.play_file(self.last_recording_path, blocking=False)

    def dispatch_rpc(self, req: dict) -> dict:
        """Execute a JSON RPC call (used by both `/api/radxa/rpc` and BLE `0xABF5`)."""
        if isinstance(req.get("params"), dict):
            merged = {**req["params"], **{k: v for k, v in req.items() if k != "params"}}
            req = merged
        op = str(req.get("op", ""))
        try:
            if op == "health":
                return {"ok": True, "result": self.health()}
            if op == "discover":
                return {"ok": True, "result": self.discover()}
            if op == "tof_frame":
                return {"ok": True, "result": self.tof.status_dict()}
            if op == "tof_config":
                rot_arg = int(req["rotation"]) if "rotation" in req and req["rotation"] is not None else None
                st = self.tof.configure(
                    enabled=bool(req.get("enabled", self.tof.enabled if rot_arg is not None else True)),
                    resolution=int(req.get("resolution", self.tof.resolution)),
                    hz=int(req.get("hz", self.tof.hz)),
                    rotation=rot_arg,
                )
                if rot_arg is not None:
                    self._save_perception_state()
                return {"ok": True, "result": st}
            if op == "camera_config":
                if "rotation" in req and req["rotation"] is not None:
                    self.camera.set_rotation(int(req["rotation"]))
                    self._save_perception_state()
                return {"ok": True, "result": self.health()["camera"]}
            if op == "camera_snapshot":
                w = max(160, min(1280, int(req.get("width", 640))))
                h = max(120, min(960, int(req.get("height", 480))))
                apply_rot = bool(req.get("apply_rotation", False))
                jpg = self.camera.snapshot_jpeg(width=w, height=h, apply_rotation=apply_rot)
                return {
                    "ok": True,
                    "result": {
                        "bytes": len(jpg),
                        "rotation": 0 if apply_rot else self.camera.rotation,
                        "jpeg_b64": base64.b64encode(jpg).decode("ascii"),
                    },
                }
            if op == "audio_play":
                if req.get("stop"):
                    self.sound.audio.stop()
                    return {"ok": True, "result": {"stopped": True}}
                trk = int(req.get("track", 28))
                self.sound.apply_volume()
                ok = self.sound.audio.play_track(trk, blocking=False)
                return {"ok": True, "result": {"played": ok, "track": trk}}
            if op == "audio_config":
                if "volume" in req:
                    self.sound.volume = max(0, min(30, int(req["volume"])))
                if "muted" in req:
                    self.sound.muted = 1 if req["muted"] else 0
                if "cue_follower" in req:
                    self.sound.cue_follower_enabled = bool(req["cue_follower"])
                self.sound.apply_volume()
                self.sound._save_state()
                return {"ok": True, "result": self.health()["audio"]}
            if op == "audio_record":
                meta = self.record_mic(
                    seconds=float(req.get("seconds", 4.0)),
                    auto_replay=bool(req.get("auto_replay", True)),
                )
                return {"ok": True, "result": meta}
            if op == "audio_replay":
                return {"ok": True, "result": {"replayed": self.replay_mic()}}
            if op == "wifi_status":
                return {"ok": True, "result": WifiManager.status()}
            if op == "wifi_scan":
                return {"ok": True, "result": {"networks": WifiManager.scan()}}
            if op == "wifi_connect":
                # Refuse network switch while robot is standing/walking
                if self.mux.last_status is not None and int(self.mux.last_status.get("state", 1)) not in (0, 1, 4, 7):
                    return {"ok": False, "error": "Oxbot Duck 正在上力，请先松力后再切换 Wi-Fi"}
                res = WifiManager.connect(str(req.get("ssid", "")), str(req.get("password", "")))
                return {"ok": True, "result": res}
            return {"ok": False, "error": f"unknown rpc op: {op}"}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}


# --- Minimal RFC-6455 WebSocket + HTTP/1.1 Server (Pure Python stdlib `asyncio`) ---


def _ws_encode_frame(opcode: int, payload: bytes) -> bytes:
    header = bytearray([0x80 | (opcode & 0x0F)])
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


async def _ws_read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes] | None:
    try:
        b1, b2 = await reader.readexactly(2)
    except (asyncio.IncompleteReadError, ConnectionError):
        return None
    opcode = b1 & 0x0F
    masked = bool(b2 & 0x80)
    length = b2 & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    if length > 4_000_000:
        return None
    mask_key = await reader.readexactly(4) if masked else b""
    data = bytearray(await reader.readexactly(length))
    if masked:
        for i in range(length):
            data[i] ^= mask_key[i & 3]
    return opcode, bytes(data)


class CompanionGatewayServer:
    """Pure API & binary WebSocket (`/ws/bridge`) + MJPEG gateway server for RK3566."""

    CORS_HEADERS = (
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type\r\n"
        "Access-Control-Allow-Private-Network: true\r\n"
    )

    def __init__(
        self,
        api: CompanionApi,
        *,
        host: str = "0.0.0.0",
        port: int = 8080,
        enable_mdns: bool = True,
    ) -> None:
        self.api = api
        self.host = host
        self.port = port
        self.enable_mdns = enable_mdns
        self._server: asyncio.AbstractServer | None = None
        self._cue_task: asyncio.Task[None] | None = None
        # Dedicated single-worker pool for UART4 so MJPEG / Wi-Fi / Audio never starve OX frames!
        self._uart_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="ox_uart")
        self._rpc_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ox_rpc")
        self._cam_pool = ThreadPoolExecutor(max_workers=6, thread_name_prefix="ox_cam")
        self._mdns = MdnsResponder(
            info_provider=lambda: (
                socket.gethostname(),
                list_lan_ipv4(),
                self.port,
                self.api.mux.last_serial[-8:] if self.api.mux.last_serial else "",
            )
        )

    async def start(self) -> None:
        self._server = await asyncio.start_server(self._handle_client, self.host, self.port)
        self._cue_task = asyncio.create_task(self._idle_cue_loop())
        if self.enable_mdns:
            self._mdns.start()

    async def stop(self) -> None:
        self._mdns.stop()
        if self._cue_task is not None:
            self._cue_task.cancel()
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
        self.api.camera.stop()
        self.api.tof.stop()
        self.api.mux.close()
        self._uart_pool.shutdown(wait=False, cancel_futures=True)
        self._rpc_pool.shutdown(wait=False, cancel_futures=True)
        self._cam_pool.shutdown(wait=False, cancel_futures=True)

    async def _idle_cue_loop(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            await asyncio.sleep(0.12)
            if self.api.sound.cue_follower_enabled:
                try:
                    await loop.run_in_executor(self._uart_pool, self.api.mux.poll_idle_status_for_cues)
                except Exception:
                    pass

    async def _send_response(
        self,
        writer: asyncio.StreamWriter,
        status: str,
        content_type: str,
        body: bytes,
        extra_headers: str = "",
    ) -> None:
        head = (
            f"HTTP/1.1 {status}\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {len(body)}\r\n"
            "Cache-Control: no-store\r\n"
            "Connection: close\r\n"
            f"{self.CORS_HEADERS}"
            f"{extra_headers}"
            "\r\n"
        ).encode("utf-8")
        writer.write(head + body)
        await writer.drain()

    async def _send_json(self, writer: asyncio.StreamWriter, obj: dict, status: str = "200 OK") -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        await self._send_response(writer, status, "application/json; charset=utf-8", raw)

    async def _handle_ws_bridge(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, ws_key: str) -> None:
        accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        ).encode("ascii")
        writer.write(handshake)
        await writer.drain()

        dec = FrameDecoder()
        loop = asyncio.get_running_loop()
        frag_buf = bytearray()
        frag_opcode = 0

        while True:
            item = await _ws_read_frame(reader)
            if item is None:
                break
            opcode, data = item
            if opcode == 0x8:  # Close
                writer.write(_ws_encode_frame(0x8, b""))
                await writer.drain()
                break
            if opcode == 0x9:  # Ping -> Pong
                writer.write(_ws_encode_frame(0xA, data))
                await writer.drain()
                continue
            if opcode == 0xA:
                continue
            if opcode == 0x0:
                frag_buf.extend(data)
                data = bytes(frag_buf)
                frag_buf.clear()
                opcode = frag_opcode
            elif opcode in (0x1, 0x2):
                frag_opcode = opcode

            if opcode == 0x2:  # Binary OX protocol bytes
                dec.feed(data)
                while (frm := dec.pop()) is not None:
                    reply = await loop.run_in_executor(
                        self._uart_pool,
                        self.api.mux.handle_raw_frame,
                        frm.opcode,
                        frm.seq,
                        frm.payload,
                    )
                    if reply is not None:
                        writer.write(_ws_encode_frame(0x2, reply))
                        await writer.drain()
            elif opcode == 0x1:  # Optional JSON RPC over text frames too!
                try:
                    req = json.loads(data.decode("utf-8"))
                    res = await loop.run_in_executor(self._rpc_pool, self.api.dispatch_rpc, req)
                    writer.write(_ws_encode_frame(0x1, json.dumps(res, ensure_ascii=False).encode("utf-8")))
                    await writer.drain()
                except Exception:
                    pass

    async def _handle_mjpeg_stream(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        loop = asyncio.get_running_loop()
        try:
            start_seq = await loop.run_in_executor(self._cam_pool, self.api.camera.add_viewer)
        except Exception as exc:
            await self._send_json(writer, {"ok": False, "error": str(exc)}, "503 Service Unavailable")
            return
        eof_task = asyncio.create_task(reader.read(64))
        try:
            seq, first_jpeg = await loop.run_in_executor(
                self._cam_pool,
                self.api.camera.wait_next_frame,
                start_seq,
                3.5,
            )
            if not first_jpeg:
                await loop.run_in_executor(self._cam_pool, self.api.camera.reset_pipeline)
                await self._send_json(
                    writer,
                    {"ok": False, "error": "camera stream timed out waiting for first frame"},
                    "503 Service Unavailable",
                )
                return
            head = (
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: multipart/x-mixed-replace; boundary=oxframe\r\n"
                "Cache-Control: no-store, no-cache, must-revalidate, max-age=0\r\n"
                "Pragma: no-cache\r\n"
                "Connection: close\r\n"
                f"{self.CORS_HEADERS}"
                "\r\n"
            ).encode("ascii")
            first_part = (
                b"--oxframe\r\n"
                b"Content-Type: image/jpeg\r\n"
                + f"Content-Length: {len(first_jpeg)}\r\n\r\n".encode("ascii")
                + first_jpeg
                + b"\r\n"
            )
            writer.write(head + first_part)
            await writer.drain()
            empty_waits = 0
            while not writer.is_closing() and not eof_task.done():
                wait_task = asyncio.ensure_future(
                    loop.run_in_executor(self._cam_pool, self.api.camera.wait_next_frame, seq, 1.0)
                )
                done, _ = await asyncio.wait({wait_task, eof_task}, return_when=asyncio.FIRST_COMPLETED)
                if eof_task in done:
                    break
                seq, jpeg = await wait_task
                if not jpeg:
                    empty_waits += 1
                    if empty_waits >= 5:
                        break
                    continue
                empty_waits = 0
                part = (
                    b"--oxframe\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                    + jpeg
                    + b"\r\n"
                )
                writer.write(part)
                await writer.drain()
        except (ConnectionError, BrokenPipeError, asyncio.CancelledError):
            pass
        finally:
            eof_task.cancel()
            await loop.run_in_executor(self._cam_pool, self.api.camera.remove_viewer)

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5.0)
        except Exception:
            writer.close()
            return

        lines = raw_head.decode("latin-1", errors="replace").split("\r\n")
        if not lines or len(lines[0].split()) < 2:
            writer.close()
            return
        method, target = lines[0].split()[0].upper(), lines[0].split()[1]
        headers: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

        parsed = urlparse(target)
        path = parsed.path
        query = parse_qs(parsed.query)
        loop = asyncio.get_running_loop()

        try:
            if method == "OPTIONS":
                await self._send_response(writer, "204 No Content", "text/plain", b"")
                return

            if path == "/ws/bridge" and headers.get("upgrade", "").lower() == "websocket":
                ws_key = headers.get("sec-websocket-key", "")
                if ws_key:
                    await self._handle_ws_bridge(reader, writer, ws_key)
                return

            body = b""
            if method == "POST":
                clen = int(headers.get("content-length", "0") or "0")
                if 0 < clen <= 1_000_000:
                    body = await asyncio.wait_for(reader.readexactly(clen), timeout=5.0)

            if path == "/" and method == "GET":
                await self._send_json(
                    writer,
                    {
                        "ok": True,
                        "service": "oxduck-rk3566-gateway",
                        "companion": "rk3566",
                        "hostname": socket.gethostname(),
                        "endpoints": [
                            "/ws/bridge",
                            "/api/radxa/health",
                            "/api/radxa/discover",
                            "/api/radxa/rpc",
                            "/api/radxa/camera/stream.mjpg",
                            "/api/radxa/camera/snapshot.jpg",
                            "/api/radxa/tof/frame",
                            "/api/radxa/audio/recording.wav",
                        ],
                    },
                )
                return

            if path == "/api/radxa/health" and method == "GET":
                data = await loop.run_in_executor(self._rpc_pool, self.api.health)
                await self._send_json(writer, {"ok": True, "result": data})
                return

            if path == "/api/radxa/discover" and method == "GET":
                data = await loop.run_in_executor(self._rpc_pool, self.api.discover)
                await self._send_json(writer, {"ok": True, "result": data})
                return

            if path == "/api/radxa/rpc" and method == "POST":
                req = json.loads(body.decode("utf-8") or "{}")
                res = await loop.run_in_executor(self._rpc_pool, self.api.dispatch_rpc, req)
                await self._send_json(writer, res)
                return

            if path == "/api/radxa/camera/stream.mjpg" and method in ("GET", "HEAD"):
                if method == "HEAD":
                    avail = self.api.camera.capture.is_available()
                    await self._send_response(
                        writer,
                        "200 OK" if avail else "503 Service Unavailable",
                        "multipart/x-mixed-replace; boundary=oxframe",
                        b"",
                    )
                else:
                    await self._handle_mjpeg_stream(reader, writer)
                return

            if path == "/api/radxa/camera/snapshot.jpg" and method in ("GET", "HEAD"):
                w = int(query.get("w", ["1280"])[0])
                h = int(query.get("h", ["960"])[0])
                apply_rot = query.get("raw", ["0"])[0] != "1"
                try:
                    jpg = await loop.run_in_executor(
                        self._cam_pool,
                        lambda: self.api.camera.snapshot_jpeg(
                            width=w,
                            height=h,
                            apply_rotation=apply_rot,
                        ),
                    )
                    dl = 'Content-Disposition: inline; filename="oxduck_snap.jpg"\r\n'
                    await self._send_response(
                        writer,
                        "200 OK",
                        "image/jpeg",
                        b"" if method == "HEAD" else jpg,
                        dl,
                    )
                except Exception as exc:
                    await self._send_json(writer, {"ok": False, "error": str(exc)}, "503 Service Unavailable")
                return

            if path == "/api/radxa/tof/frame" and method == "GET":
                st = await loop.run_in_executor(self._rpc_pool, self.api.tof.status_dict)
                await self._send_json(writer, {"ok": True, "result": st})
                return

            if path == "/api/radxa/tof/config" and method == "POST":
                req = json.loads(body.decode("utf-8") or "{}")
                res = await loop.run_in_executor(
                    self._rpc_pool,
                    self.api.dispatch_rpc,
                    {"op": "tof_config", **req},
                )
                await self._send_json(writer, res)
                return

            if path == "/api/radxa/audio/recording.wav" and method == "GET":
                rec_file = self.api.last_recording_path
                if not rec_file.is_file():
                    await self._send_json(writer, {"ok": False, "error": "no recording yet"}, "404 Not Found")
                else:
                    wav_bytes = rec_file.read_bytes()
                    await self._send_response(writer, "200 OK", "audio/wav", wav_bytes)
                return

            if path in (
                "/api/radxa/camera/config",
                "/api/radxa/audio/play",
                "/api/radxa/audio/config",
                "/api/radxa/audio/record",
                "/api/radxa/audio/replay",
                "/api/radxa/wifi/status",
                "/api/radxa/wifi/scan",
                "/api/radxa/wifi/connect",
            ):
                op_map = {
                    "/api/radxa/camera/config": "camera_config",
                    "/api/radxa/audio/play": "audio_play",
                    "/api/radxa/audio/config": "audio_config",
                    "/api/radxa/audio/record": "audio_record",
                    "/api/radxa/audio/replay": "audio_replay",
                    "/api/radxa/wifi/status": "wifi_status",
                    "/api/radxa/wifi/scan": "wifi_scan",
                    "/api/radxa/wifi/connect": "wifi_connect",
                }
                req = json.loads(body.decode("utf-8") or "{}") if body else {}
                req["op"] = op_map[path]
                res = await loop.run_in_executor(self._rpc_pool, self.api.dispatch_rpc, req)
                await self._send_json(writer, res)
                return

            await self._send_json(writer, {"ok": False, "error": f"not found: {path}"}, "404 Not Found")
        except Exception as exc:
            try:
                await self._send_json(writer, {"ok": False, "error": str(exc)}, "500 Internal Server Error")
            except Exception:
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
