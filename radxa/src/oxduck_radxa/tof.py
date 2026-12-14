"""VL53L5CX 4x4 / 8x8 ToF sensor discovery, zero-dependency chip-ID probe, and ranging."""
from __future__ import annotations

from collections import deque
import ctypes
from dataclasses import dataclass
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

VL53L5CX_I2C_ADDR = 0x29
VL53L5CX_DEVICE_ID = 0xF0
VL53L5CX_REVISION_ID = 0x02

VALID_TOF_STATUSES: frozenset[int] = frozenset({4, 5, 6, 9, 10, 13})
MIN_VALID_TOF_MM = 100
MAX_VALID_TOF_MM = 4000
VALID_ROTATIONS = (0, 90, 180, 270)
DEFAULT_TOF_ROTATION = 180

SOFTWARE_I2C_NAMES = ("i2c-pin3-5", "i2c-respeaker", "f0000000.i2c", "i2c-gpio")

_I2C_RDWR = 0x0707
_I2C_M_RD = 0x0001


class _I2cMsg(ctypes.Structure):
    _fields_ = [
        ("addr", ctypes.c_uint16),
        ("flags", ctypes.c_uint16),
        ("len", ctypes.c_uint16),
        ("buf", ctypes.POINTER(ctypes.c_uint8)),
    ]


class _I2cRdwrIoctlData(ctypes.Structure):
    _fields_ = [
        ("msgs", ctypes.POINTER(_I2cMsg)),
        ("nmsgs", ctypes.c_uint32),
    ]


def find_pin3_5_i2c_bus(sys_i2c_root: Path = Path("/sys/bus/i2c/devices")) -> int | None:
    """Locate the Linux I2C bus index for header pins 3/5 (`i2c-pin3-5` / `i2c-respeaker`)."""
    if not sys_i2c_root.is_dir():
        return None
    for entry in sorted(sys_i2c_root.glob("i2c-*")):
        suffix = entry.name.removeprefix("i2c-")
        if not suffix.isdigit():
            continue
        name_file = entry / "name"
        if not name_file.is_file():
            continue
        bus_name = name_file.read_text(encoding="utf-8", errors="replace").strip().lower()
        if any(tag in bus_name for tag in SOFTWARE_I2C_NAMES):
            return int(suffix)
    return None


def find_hat_codec_i2c_bus(sys_i2c_root: Path = Path("/sys/bus/i2c/devices")) -> int | None:
    """Locate the I2C bus hosting the ReSpeaker HAT's TLV320AIC3104 (`*-0018`), shared with Grove `J3`."""
    if not sys_i2c_root.is_dir():
        return None
    for entry in sorted(sys_i2c_root.glob("*-0018")):
        prefix = entry.name.split("-", 1)[0]
        if prefix.isdigit():
            return int(prefix)
    return None


def detect_tof_i2c_bus(
    sys_i2c_root: Path = Path("/sys/bus/i2c/devices"),
    dev_root: Path = Path("/dev"),
) -> int:
    """Auto-detect the active I2C bus for Grove `J3` (`i2c-pin3-5`, HAT codec bus `i2c-3`, or `i2c-7`)."""
    candidates: list[int] = []
    for bus in (find_pin3_5_i2c_bus(sys_i2c_root), find_hat_codec_i2c_bus(sys_i2c_root), 3, 7):
        if bus is not None and bus not in candidates:
            candidates.append(bus)
    existing = [b for b in candidates if (dev_root / f"i2c-{b}").exists()]
    for bus in existing:
        alive, _ = probe_vl53l5cx(bus)
        if alive:
            return bus
    if existing:
        return existing[0]
    return candidates[0] if candidates else 7


def i2c_read_reg16(bus: int, addr: int, reg16: int, length: int = 1) -> bytes:
    """Perform a combined 16-bit register write + read (`I2C_RDWR`) with zero pip packages."""
    dev = f"/dev/i2c-{bus}"
    tx = (ctypes.c_uint8 * 2)((reg16 >> 8) & 0xFF, reg16 & 0xFF)
    rx = (ctypes.c_uint8 * length)()
    msgs = (_I2cMsg * 2)(
        _I2cMsg(addr=addr, flags=0, len=2, buf=tx),
        _I2cMsg(addr=addr, flags=_I2C_M_RD, len=length, buf=rx),
    )
    pkt = _I2cRdwrIoctlData(msgs=msgs, nmsgs=2)
    fd = os.open(dev, os.O_RDWR)
    try:
        fcntl.ioctl(fd, _I2C_RDWR, pkt)
    finally:
        os.close(fd)
    return bytes(rx)


def probe_vl53l5cx(bus: int, addr: int = VL53L5CX_I2C_ADDR) -> tuple[bool, str]:
    """Read ST VL53L5CX `device_id` (`0x0000`) & `revision_id` (`0x0001`) directly over `/dev/i2c-N`."""
    try:
        # Put interface into host-read state and query chip signature (ST ULD `vl53l5cx_is_alive`).
        dev_id = i2c_read_reg16(bus, addr, 0x0000, 1)[0]
        rev_id = i2c_read_reg16(bus, addr, 0x0001, 1)[0]
    except OSError as exc:
        return False, f"no response at 0x{addr:02x} on i2c-{bus} ({exc.strerror or exc})"
    if dev_id == VL53L5CX_DEVICE_ID and rev_id == VL53L5CX_REVISION_ID:
        return True, f"VL53L5CX alive on i2c-{bus} @ 0x{addr:02x} (id=0x{dev_id:02x}, rev=0x{rev_id:02x})"
    return (
        True,
        f"device responded on i2c-{bus} @ 0x{addr:02x} (reg0=0x{dev_id:02x}, reg1=0x{rev_id:02x}; firmware may already be booted)",
    )


def _flatten(nested) -> list[int]:
    out: list[int] = []
    for item in nested:
        try:
            out.extend(_flatten(item))
        except TypeError:
            out.append(int(item))
    return out


def normalize_rotation(degrees: int, *, fallback: int = DEFAULT_TOF_ROTATION) -> int:
    """Normalize clockwise quarter-turns, using the sensor's mounting angle otherwise."""
    rot = int(degrees) % 360
    return rot if rot in VALID_ROTATIONS else fallback


def rotate_grid_cw(values: list[int], n: int, degrees: int) -> list[int]:
    """Rotate a flat `n x n` row-major array clockwise by `0, 90, 180, or 270` degrees."""
    rot = normalize_rotation(degrees)
    if rot == 0 or len(values) != n * n:
        return list(values)
    if rot == 180:
        return list(reversed(values))
    out = [0] * (n * n)
    if rot == 90:
        for r in range(n):
            for c in range(n):
                out[r * n + c] = values[(n - 1 - c) * n + r]
    else:  # 270 CW == 90 CCW
        for r in range(n):
            for c in range(n):
                out[r * n + c] = values[c * n + (n - 1 - r)]
    return out


@dataclass(frozen=True)
class TofFrame:
    resolution: int  # 4 or 8
    distances_mm: list[int]  # length resolution^2
    statuses: list[int]  # ST ULD target_status per zone

    def rotated(self, degrees: int) -> TofFrame:
        rot = normalize_rotation(degrees)
        if rot == 0:
            return self
        return TofFrame(
            resolution=self.resolution,
            distances_mm=rotate_grid_cw(self.distances_mm, self.resolution, rot),
            statuses=rotate_grid_cw(self.statuses, self.resolution, rot),
        )

    def valid_distances_mm(self, *, center_only: bool = False) -> list[int]:
        n = self.resolution
        if center_only and n >= 4:
            lo = n // 4
            hi = n - lo
            indices = [r * n + c for r in range(lo, hi) for c in range(lo, hi)]
        else:
            indices = list(range(n * n))
        return [
            self.distances_mm[i]
            for i in indices
            if i < len(self.distances_mm)
            and i < len(self.statuses)
            and self.statuses[i] in VALID_TOF_STATUSES
            and MIN_VALID_TOF_MM <= self.distances_mm[i] <= MAX_VALID_TOF_MM
        ]

    def nearest_mm(self, *, center_only: bool = True) -> int | None:
        vals = self.valid_distances_mm(center_only=center_only)
        return min(vals) if vals else None

    def obstacle_ahead(self, threshold_mm: int = 220) -> bool:
        nearest = self.nearest_mm(center_only=True)
        return nearest is not None and nearest <= threshold_mm

    def format_grid(self) -> str:
        n = self.resolution
        lines: list[str] = []
        for r in range(n):
            cells = []
            for c in range(n):
                idx = r * n + c
                d = self.distances_mm[idx]
                ok = (
                    self.statuses[idx] in VALID_TOF_STATUSES
                    and MIN_VALID_TOF_MM <= d <= MAX_VALID_TOF_MM
                )
                cells.append(f"{d:5d}{' ' if ok else '?'}")
            lines.append("  " + " ".join(cells))
        return "\n".join(lines)


class TofTemporalFilter:
    """3-frame 2-of-3 median stabilizer eliminating 1-frame phantom spikes and range jitter."""

    def __init__(self, window: int = 3) -> None:
        self.window = max(1, int(window))
        self._history: deque[TofFrame] = deque(maxlen=self.window)

    def reset(self) -> None:
        self._history.clear()

    def push(self, frame: TofFrame) -> TofFrame:
        if self._history and self._history[-1].resolution != frame.resolution:
            self._history.clear()
        self._history.append(frame)
        if len(self._history) < 2:
            return frame
        zones = frame.resolution * frame.resolution
        out_dist = [0] * zones
        out_stat = [255] * zones
        min_hits = 2 if len(self._history) >= 2 else 1
        for i in range(zones):
            samples = [
                f.distances_mm[i]
                for f in self._history
                if i < len(f.distances_mm)
                and i < len(f.statuses)
                and f.statuses[i] in VALID_TOF_STATUSES
                and MIN_VALID_TOF_MM <= f.distances_mm[i] <= MAX_VALID_TOF_MM
            ]
            if len(samples) >= min_hits:
                samples.sort()
                mid = len(samples) // 2
                med = (
                    samples[mid]
                    if len(samples) % 2 == 1
                    else int(round((samples[mid - 1] + samples[mid]) / 2.0))
                )
                out_dist[i] = med
                out_stat[i] = 5
        return TofFrame(
            resolution=frame.resolution,
            distances_mm=out_dist,
            statuses=out_stat,
        )


_SHIM_C_SOURCE = r"""
#include <errno.h>
#include <fcntl.h>
#include <linux/i2c.h>
#include <linux/i2c-dev.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#define _PLATFORM_H_
typedef struct { uint16_t address; int fd; } VL53L5CX_Platform;
#define VL53L5CX_NB_TARGET_PER_ZONE 1U
#define VL53L5CX_DISABLE_AMBIENT_PER_SPAD
#define VL53L5CX_DISABLE_NB_SPADS_ENABLED
#define VL53L5CX_DISABLE_SIGNAL_PER_SPAD
#define VL53L5CX_DISABLE_RANGE_SIGMA_MM
#define VL53L5CX_DISABLE_REFLECTANCE_PERCENT
#define VL53L5CX_DISABLE_MOTION_INDICATOR

uint8_t RdByte(VL53L5CX_Platform *p, uint16_t reg, uint8_t *v);
uint8_t WrByte(VL53L5CX_Platform *p, uint16_t reg, uint8_t v);
uint8_t RdMulti(VL53L5CX_Platform *p, uint16_t reg, uint8_t *v, uint32_t n);
uint8_t WrMulti(VL53L5CX_Platform *p, uint16_t reg, uint8_t *v, uint32_t n);
void SwapBuffer(uint8_t *b, uint16_t n);
uint8_t WaitMs(VL53L5CX_Platform *p, uint32_t ms);

#include "vl53l5cx_api.h"
#include "vl53l5cx_api.c"

#define CHUNK 2048u
static uint8_t wr_buf[CHUNK + 2];

static uint8_t xfer(VL53L5CX_Platform *p, struct i2c_msg *msgs, int n) {
    struct i2c_rdwr_ioctl_data d = { .msgs = msgs, .nmsgs = (uint32_t)n };
    return ioctl(p->fd, I2C_RDWR, &d) < 0 ? 255 : 0;
}
uint8_t RdMulti(VL53L5CX_Platform *p, uint16_t reg, uint8_t *values, uint32_t size) {
    uint32_t off = 0;
    while (off < size) {
        uint16_t idx = (uint16_t)(reg + off);
        uint32_t n = size - off > CHUNK ? CHUNK : size - off;
        uint8_t ib[2] = { (uint8_t)(idx >> 8), (uint8_t)idx };
        struct i2c_msg m[2] = {
            { .addr = (uint16_t)(p->address >> 1), .flags = 0, .len = 2, .buf = ib },
            { .addr = (uint16_t)(p->address >> 1), .flags = I2C_M_RD, .len = (uint16_t)n, .buf = values + off },
        };
        if (xfer(p, m, 2)) return 255;
        off += n;
    }
    return 0;
}
uint8_t WrMulti(VL53L5CX_Platform *p, uint16_t reg, uint8_t *values, uint32_t size) {
    uint32_t off = 0;
    while (off < size) {
        uint16_t idx = (uint16_t)(reg + off);
        uint32_t n = size - off > CHUNK ? CHUNK : size - off;
        wr_buf[0] = (uint8_t)(idx >> 8);
        wr_buf[1] = (uint8_t)idx;
        memcpy(wr_buf + 2, values + off, n);
        struct i2c_msg m = { .addr = (uint16_t)(p->address >> 1), .flags = 0, .len = (uint16_t)(n + 2), .buf = wr_buf };
        if (xfer(p, &m, 1)) return 255;
        off += n;
    }
    return 0;
}
uint8_t RdByte(VL53L5CX_Platform *p, uint16_t reg, uint8_t *v) { return RdMulti(p, reg, v, 1); }
uint8_t WrByte(VL53L5CX_Platform *p, uint16_t reg, uint8_t v) { return WrMulti(p, reg, &v, 1); }
void SwapBuffer(uint8_t *b, uint16_t size) {
    for (uint16_t i = 0; i + 3 < size; i += 4) {
        uint8_t t0 = b[i], t1 = b[i + 1];
        b[i] = b[i + 3]; b[i + 1] = b[i + 2]; b[i + 2] = t1; b[i + 3] = t0;
    }
}
uint8_t WaitMs(VL53L5CX_Platform *p, uint32_t ms) {
    (void)p;
    struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) == -1 && errno == EINTR) {}
    return 0;
}

static VL53L5CX_Configuration g_dev;
static VL53L5CX_ResultsData g_res;

int oxduck_vl5_start(const char *dev_path, uint8_t addr7, uint8_t zones, uint8_t hz) {
    memset(&g_dev, 0, sizeof(g_dev));
    g_dev.platform.address = (uint16_t)(addr7 << 1);
    g_dev.platform.fd = open(dev_path, O_RDWR);
    if (g_dev.platform.fd < 0) return -1;
    if (vl53l5cx_init(&g_dev)) { close(g_dev.platform.fd); g_dev.platform.fd = -1; return -2; }
    if (vl53l5cx_set_resolution(&g_dev, zones)) return -3;
    /* Continuous mode uses the full frame budget (~10x higher SNR than default 5ms autonomous);
       STRONGEST target order rejects weak cover-window crosstalk in favor of real room echoes. */
    (void)vl53l5cx_set_ranging_mode(&g_dev, VL53L5CX_RANGING_MODE_CONTINUOUS);
    (void)vl53l5cx_set_target_order(&g_dev, VL53L5CX_TARGET_ORDER_STRONGEST);
    (void)vl53l5cx_set_sharpener_percent(&g_dev, 20);
    if (vl53l5cx_set_ranging_frequency_hz(&g_dev, hz)) return -4;
    if (vl53l5cx_start_ranging(&g_dev)) return -5;
    return 0;
}
int oxduck_vl5_ready(void) {
    uint8_t rdy = 0;
    if (vl53l5cx_check_data_ready(&g_dev, &rdy)) return -1;
    return rdy ? 1 : 0;
}
int oxduck_vl5_read(int16_t *dist_mm, uint8_t *status, uint8_t zones) {
    if (vl53l5cx_get_ranging_data(&g_dev, &g_res)) return -1;
    memcpy(dist_mm, g_res.distance_mm, zones * sizeof(int16_t));
    memcpy(status, g_res.target_status, zones);
    return 0;
}
void oxduck_vl5_stop(void) {
    if (g_dev.platform.fd >= 0) {
        vl53l5cx_stop_ranging(&g_dev);
        close(g_dev.platform.fd);
        g_dev.platform.fd = -1;
    }
}
"""


def _load_or_build_native_uld() -> ctypes.CDLL | None:
    """Load prebuilt or on-board ST BSD-3-Clause VL53L5CX ULD shared library if available."""
    env_so = os.environ.get("OXDUCK_VL53L5CX_SO")
    shim_tag = hashlib.sha1(_SHIM_C_SOURCE.encode("utf-8")).hexdigest()[:8]
    cache_so = Path.home() / ".cache" / "oxduck" / f"liboxduck_vl53l5cx_{shim_tag}.so"
    for candidate in (Path(env_so) if env_so else None, cache_so):
        if candidate is not None and candidate.is_file():
            return ctypes.CDLL(str(candidate))
    if not shutil.which("gcc"):
        return None
    uld_dirs = [
        Path("/opt/oxbot-duck/vendor/vl53l5cx"),
        Path.home() / "microduck" / "tof" / "vendor" / "vl53l5cx",
        *sorted(Path("/home").glob("*/microduck/tof/vendor/vl53l5cx")),
    ]
    for uld in uld_dirs:
        if (uld / "vl53l5cx_api.c").is_file() and (uld / "vl53l5cx_buffers.h").is_file():
            cache_so.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile("w", suffix=".c", delete=False) as tmp_c:
                tmp_c.write(_SHIM_C_SOURCE)
                c_path = Path(tmp_c.name)
            try:
                res = subprocess.run(
                    ["gcc", "-O2", "-shared", "-fPIC", f"-I{uld}", str(c_path), "-o", str(cache_so)],
                    capture_output=True,
                )
            finally:
                c_path.unlink(missing_ok=True)
            if res.returncode == 0 and cache_so.is_file():
                return ctypes.CDLL(str(cache_so))
    return None


class TofSensor:
    """High-level VL53L5CX multi-zone ToF driver (`vl53l5cx-ctypes` or native ST C ULD)."""

    def __init__(self, bus: int | None = None, *, resolution: int = 4, hz: int = 15) -> None:
        if resolution not in (4, 8):
            raise ValueError("resolution must be 4 or 8")
        self.bus = bus if bus is not None else detect_tof_i2c_bus()
        self.resolution = resolution
        self.hz = hz
        self._driver = None
        self._native_lib: ctypes.CDLL | None = None
        self._ranging = False

    def start(self) -> TofSensor:
        try:
            import smbus2  # type: ignore[import-not-found]
            import vl53l5cx_ctypes as vl53l5cx  # type: ignore[import-not-found]

            self._driver = vl53l5cx.VL53L5CX(i2c_dev=smbus2.SMBus(self.bus))
            self._driver.set_resolution(self.resolution * self.resolution)
            for m_name, m_arg in (
                ("set_ranging_mode", 1),  # CONTINUOUS = 1
                ("set_target_order", 2),  # STRONGEST = 2
                ("set_sharpener_percent", 20),
            ):
                fn = getattr(self._driver, m_name, None)
                if callable(fn):
                    try:
                        fn(m_arg)
                    except Exception:
                        pass
            self._driver.set_ranging_frequency_hz(self.hz)
            self._driver.start_ranging()
            self._ranging = True
            return self
        except ImportError as orig_exc:
            lib = _load_or_build_native_uld()
            if lib is None:
                raise orig_exc
            lib.oxduck_vl5_start.argtypes = [ctypes.c_char_p, ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint8]
            lib.oxduck_vl5_read.argtypes = [
                ctypes.POINTER(ctypes.c_int16),
                ctypes.POINTER(ctypes.c_uint8),
                ctypes.c_uint8,
            ]
            rc = lib.oxduck_vl5_start(
                f"/dev/i2c-{self.bus}".encode(),
                VL53L5CX_I2C_ADDR,
                self.resolution * self.resolution,
                self.hz,
            )
            if rc != 0:
                raise RuntimeError(f"VL53L5CX native init failed on /dev/i2c-{self.bus} (rc={rc})") from orig_exc
            self._native_lib = lib
            self._ranging = True
            return self

    def stop(self) -> None:
        if self._ranging:
            if self._driver is not None:
                try:
                    self._driver.stop_ranging()
                except Exception:
                    pass
            elif self._native_lib is not None:
                try:
                    self._native_lib.oxduck_vl5_stop()
                except Exception:
                    pass
        self._ranging = False

    def __enter__(self) -> TofSensor:
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.stop()

    def read_frame(self, timeout: float = 1.0) -> TofFrame:
        if not self._ranging or (self._driver is None and self._native_lib is None):
            raise RuntimeError("TofSensor is not started")
        n = self.resolution * self.resolution
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._driver is not None:
                if self._driver.data_ready():
                    raw = self._driver.get_data()
                    return TofFrame(
                        resolution=self.resolution,
                        distances_mm=_flatten(raw.distance_mm)[:n],
                        statuses=_flatten(raw.target_status)[:n],
                    )
            elif self._native_lib is not None:
                if self._native_lib.oxduck_vl5_ready() == 1:
                    dist = (ctypes.c_int16 * n)()
                    stat = (ctypes.c_uint8 * n)()
                    if self._native_lib.oxduck_vl5_read(dist, stat, n) == 0:
                        return TofFrame(
                            resolution=self.resolution,
                            distances_mm=[int(dist[i]) for i in range(n)],
                            statuses=[int(stat[i]) for i in range(n)],
                        )
            time.sleep(0.005)
        raise TimeoutError(f"VL53L5CX frame not ready within {timeout:.2f} s")
