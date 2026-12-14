"""IMX219 CSI camera discovery and frame capture on Radxa ZERO 3W (`rkisp_mainpath`)."""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

_GST_FLIP_METHOD = {
    90: "clockwise",
    180: "rotate-180",
    270: "counterclockwise",
}

AE_TARGET_LUMA = 108.0
AE_DEADBAND = 0.10
AE_SOFT_LINES = 650.0
AE_HARD_LINES = 1200.0
AE_MAX_ANALOGUE = 11.0
AE_MAX_DIGITAL = 8.0


def compute_scene_luma(y_plane: bytes) -> float:
    """Compute highlight-trimmed mean luma (0..255) from an NV12 Y plane.

    When a small bright light source (<35% of pixels >= 242) is in view, exclude
    saturated lamp pixels so ceiling lights or windows do not under-expose the room.
    """
    if not y_plane:
        return AE_TARGET_LUMA
    non_clipped_sum = 0
    non_clipped_cnt = 0
    total_sum = 0
    for b in y_plane:
        total_sum += b
        if b < 242:
            non_clipped_sum += b
            non_clipped_cnt += 1
    n = len(y_plane)
    clipped_ratio = (n - non_clipped_cnt) / n
    if non_clipped_cnt > 0 and clipped_ratio < 0.35:
        return non_clipped_sum / non_clipped_cnt
    return total_sum / n


@dataclass(frozen=True)
class AeControls:
    exposure: int
    analogue_gain: int
    gain: int


class SoftwareAutoExposure:
    """Continuous damped software auto-exposure for RK3566 `rkisp` + `IMX219`.

    Rockchip's `rkaiq_3A_server` handles AWB/CCM/gamma/denoise, but only sets
    sensor exposure once on stream start and stops tracking brightness changes.
    """

    def __init__(self, exposure: int = 650, analogue_gain: int = 1024) -> None:
        self.exposure = max(8.0, min(AE_HARD_LINES, float(exposure)))
        self.analogue = max(1.0, min(AE_MAX_ANALOGUE, float(analogue_gain) / 256.0))
        self.digital = 1.0
        self.written: AeControls | None = None

    def current_controls(self) -> AeControls:
        ctrl = AeControls(
            exposure=int(round(self.exposure)),
            analogue_gain=int(round(self.analogue * 256.0)),
            gain=int(round(self.digital * 256.0)),
        )
        self.written = ctrl
        return ctrl

    def step(self, mean_luma: float) -> AeControls | None:
        ratio = max(0.25, min(4.0, AE_TARGET_LUMA / max(1.0, float(mean_luma))))
        if abs(1.0 - ratio) < AE_DEADBAND:
            return None
        max_budget = AE_HARD_LINES * AE_MAX_ANALOGUE * AE_MAX_DIGITAL
        budget = max(8.0, min(max_budget, self.exposure * self.analogue * self.digital * (ratio ** 0.6)))
        self.exposure = min(budget, AE_SOFT_LINES)
        self.analogue = max(1.0, min(AE_MAX_ANALOGUE, budget / self.exposure))
        self.exposure = max(self.exposure, min(AE_HARD_LINES, budget / self.analogue))
        self.digital = max(1.0, min(AE_MAX_DIGITAL, budget / (self.exposure * self.analogue)))
        nxt = AeControls(
            exposure=int(round(self.exposure)),
            analogue_gain=int(round(self.analogue * 256.0)),
            gain=int(round(self.digital * 256.0)),
        )
        if nxt == self.written:
            return None
        self.written = nxt
        return nxt


def apply_v4l2_ae_controls(device: str, ctrl: AeControls) -> bool:
    """Write `exposure`, `analogue_gain`, and optional ISP `gain` via `v4l2-ctl`."""
    if not shutil.which("v4l2-ctl") or not Path(device).exists():
        return False
    r1 = subprocess.run(
        [
            "v4l2-ctl",
            "-d",
            device,
            f"--set-ctrl=exposure={ctrl.exposure},analogue_gain={ctrl.analogue_gain}",
        ],
        capture_output=True,
        timeout=2,
    )
    if ctrl.gain > 256:
        subprocess.run(
            ["v4l2-ctl", "-d", device, f"--set-ctrl=gain={ctrl.gain}"],
            capture_output=True,
            timeout=2,
        )
    return r1.returncode == 0


def rotate_jpeg_bytes(jpeg_bytes: bytes, degrees: int) -> bytes:
    """Rotate a single JPEG frame clockwise (`90, 180, 270`) for upright file download."""
    rot = int(degrees) % 360
    if rot not in _GST_FLIP_METHOD or not jpeg_bytes:
        return jpeg_bytes
    if shutil.which("jpegtran"):
        res = subprocess.run(
            ["jpegtran", "-rotate", str(rot), "-copy", "none"],
            input=jpeg_bytes,
            capture_output=True,
            timeout=5,
        )
        if res.returncode == 0 and res.stdout.startswith(b"\xff\xd8"):
            return res.stdout
    if shutil.which("gst-launch-1.0"):
        with tempfile.TemporaryDirectory(prefix="oxduck_rot_") as td:
            src = Path(td) / "in.jpg"
            dst = Path(td) / "out.jpg"
            src.write_bytes(jpeg_bytes)
            cmd = [
                "gst-launch-1.0",
                "-q",
                "filesrc",
                f"location={src}",
                "!",
                "jpegdec",
                "!",
                "videoflip",
                f"method={_GST_FLIP_METHOD[rot]}",
                "!",
                "jpegenc",
                "quality=90",
                "!",
                "filesink",
                f"location={dst}",
            ]
            res = subprocess.run(cmd, capture_output=True, timeout=8)
            if res.returncode == 0 and dst.is_file() and dst.stat().st_size > 0:
                return dst.read_bytes()
    return jpeg_bytes


def ensure_stable_sensor_mode() -> bool:
    """Pin `IMX219` + `rkisp` to `1920x1080` so `rkaiq_3A` 3DNR/IOMMU buffers never overflow and lock RK3566."""
    if not shutil.which("media-ctl"):
        return False
    for idx in range(4):
        media_dev = f"/dev/media{idx}"
        if not Path(media_dev).exists():
            continue
        probe = subprocess.run(["media-ctl", "-p", "-d", media_dev], capture_output=True, text=True, timeout=3)
        if probe.returncode != 0 or "imx219" not in probe.stdout.lower():
            continue
        m = re.search(r"- entity \d+:\s+([^\n(]*imx219[^\n(]*?)\s+\(", probe.stdout, flags=re.IGNORECASE)
        if not m:
            continue
        sensor_entity = m.group(1).strip()
        if "SRGGB10_1X10/1920x1080" in probe.stdout and "crop:(0,0)/1920x1080" in probe.stdout:
            return True
        steps = [
            f'"{sensor_entity}":0[fmt:SRGGB10_1X10/1920x1080]',
            '"rockchip-csi2-dphy0":0[fmt:SRGGB10_1X10/1920x1080]',
            '"rockchip-csi2-dphy0":1[fmt:SRGGB10_1X10/1920x1080]',
            '"rkisp-csi-subdev":0[fmt:SRGGB10_1X10/1920x1080]',
            '"rkisp-csi-subdev":1[fmt:SRGGB10_1X10/1920x1080]',
            '"rkisp-isp-subdev":0[fmt:SRGGB10_1X10/1920x1080 crop:(0,0)/1920x1080]',
            '"rkisp-isp-subdev":2[fmt:YUYV8_2X8/1920x1080 crop:(0,0)/1920x1080]',
        ]
        for rule in steps:
            subprocess.run(["media-ctl", "-d", media_dev, "--set-v4l2", rule], capture_output=True, timeout=2)
        return True
    return False


def detect_rkisp_video_device(sys_v4l_root: Path = Path("/sys/class/video4linux")) -> str | None:
    """Locate `/dev/videoN` exposed by `rkisp_mainpath` (typically `/dev/video0`)."""
    symlink = Path("/dev/video-camera0")
    if symlink.exists():
        return str(symlink.resolve())
    if not sys_v4l_root.is_dir():
        return None
    fallback: str | None = None
    for entry in sorted(sys_v4l_root.glob("video*")):
        name_file = entry / "name"
        if not name_file.is_file():
            continue
        name = name_file.read_text(encoding="utf-8", errors="replace").strip()
        dev = f"/dev/{entry.name}"
        if name == "rkisp_mainpath":
            return dev
        if fallback is None and "rkisp" in name.lower():
            fallback = dev
    return fallback


def is_imx219_bound(sys_i2c_root: Path = Path("/sys/bus/i2c/devices")) -> bool:
    """Check whether `imx219` sensor (`2-0010`) is bound on MIPI CSI I2C2."""
    dev = sys_i2c_root / "2-0010"
    if not (dev / "driver").is_dir():
        return False
    name_file = dev / "name"
    return (
        "imx219" in (dev / "driver").resolve().name.lower()
        or (name_file.is_file() and "imx219" in name_file.read_text(encoding="utf-8", errors="replace").lower())
    )


class CameraCapture:
    """Low-overhead JPEG snapshot and frame grabber for the head IMX219 camera."""

    def __init__(self, device: str | None = None) -> None:
        self.device = device or detect_rkisp_video_device() or "/dev/video0"

    def is_available(self) -> bool:
        return Path(self.device).exists() and is_imx219_bound()

    def capture_jpeg(
        self,
        out_path: Path,
        *,
        width: int = 1280,
        height: int = 720,
        warmup_frames: int = 6,
    ) -> Path:
        """Grab one auto-exposed JPEG frame using GStreamer (`rkisp_mainpath` NV12)."""
        if not Path(self.device).exists():
            raise RuntimeError(f"camera device {self.device} does not exist")
        ensure_stable_sensor_mode()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        if shutil.which("gst-launch-1.0"):
            # Let 3A (`rkaiq_3A`) settle across a few frames, then keep the last frame via multifilesink.
            count = max(1, int(warmup_frames))
            cmd = [
                "gst-launch-1.0",
                "-q",
                "v4l2src",
                f"device={self.device}",
                f"num-buffers={count}",
                "!",
                f"video/x-raw,format=NV12,width={width},height={height}",
                "!",
                "videoconvert",
                "!",
                "jpegenc",
                "quality=90",
                "!",
                "multifilesink",
                f"location={out_path}",
                "max-files=1",
            ]
            subprocess.run(cmd, check=True, timeout=15)
            if not out_path.is_file() or out_path.stat().st_size == 0:
                raise RuntimeError("gst-launch-1.0 finished without producing a JPEG file")
            return out_path
        raise RuntimeError("gst-launch-1.0 is required for NV12 -> JPEG camera capture")
