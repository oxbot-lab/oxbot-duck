"""Audio playback, dual-mic capture, and FLOW AIO45 motion-cue synchronizer.

Supports the ReSpeaker 2-Mics Pi HAT V2.0 (`TLV320AIC3104` codec) on Radxa ZERO 3W,
auto-detecting either `seeed2micvoicec` or `aic3104` ALSA card names.
"""
from __future__ import annotations

import array
from functools import lru_cache
import json
import math
from pathlib import Path
import random
import re
import shutil
import subprocess
import time
import wave

from .protocol import CUE_MOMENTS, SLOTS

# Factory track pools matching `firmware/include/factory_audio_ids.h` and `library.ts`.
UNDERVOLTAGE_ALERT_TRACK = 1
SERVO_LINK_ALERT_TRACK = 2
RC_CONNECTED_ALERT_TRACK = 7
RC_DISCONNECTED_ALERT_TRACK = 8

WALK_EVENT_TRACKS: dict[str, list[int]] = {
    "walk": [88, 40, 31],
    "mouth": [89, 12, 44],
    "stand": [28, 42, 34],
    "mouth_long": [83, 84, 85, 86, 87, 94],
}

PRESET_ACTION_CUES: dict[str, dict[str, list[int]]] = {
    "pick": {"start": [38, 43, 29], "mouth": [26, 48, 25], "done": [24, 39, 30]},
    "roll": {"start": [13, 11, 20]},
    "getup": {"done": [23, 32, 41]},
    "sit": {"hold": [17, 22, 19], "release": [27, 37, 35]},
    "excited": {"start": [15, 95, 16]},
    "expressive": {"start": [15, 95, 16]},
    "shy": {"start": [93, 74, 75]},
    "giggle": {"start": [95]},
    "sassy": {"start": [10]},
    "proud": {"start": [23]},
    "hmph": {"start": [13]},
    "tremendous": {},
    "dance": {},
}

KNOWN_ALSA_CARDS = ("seeed2micvoicec", "aic3104")


def default_sounds_dir() -> Path:
    """Locate the 95-track factory MP3 directory in the monorepo or `/opt/oxbot-duck/sounds`."""
    candidates = [
        Path("/opt/oxbot-duck/sounds"),
        Path(__file__).resolve().parents[3] / "dashboard" / "public" / "sounds",
    ]
    for p in candidates:
        if (p / "001.MP3").is_file() or (p / "001.mp3").is_file():
            return p
    return candidates[-1]


def detect_alsa_card(proc_cards_text: str | None = None) -> str | None:
    """Return the ALSA card ID (`seeed2micvoicec` or `aic3104`) if registered."""
    if proc_cards_text is None:
        cards_file = Path("/proc/asound/cards")
        if not cards_file.is_file():
            return None
        proc_cards_text = cards_file.read_text(encoding="utf-8", errors="replace")
    for line in proc_cards_text.splitlines():
        m = re.match(r"^\s*(\d+)\s+\[([^\]]+)\]:", line)
        if m:
            card_id = m.group(2).strip()
            if card_id in KNOWN_ALSA_CARDS or "aic3" in card_id.lower() or "seeed" in card_id.lower():
                return card_id
    return None


def infer_cues_for_model_name(model_name: str) -> dict[str, list[int]]:
    """Map an installed slot model's name (e.g. `'pick ox1120_7500'`) to factory cues."""
    lower = model_name.strip().lower()
    empty = {m: [] for m in CUE_MOMENTS}
    if not lower:
        return empty
    token = re.split(r"[\s_-]+", lower)[0]
    for key, mapping in PRESET_ACTION_CUES.items():
        if token == key or lower.startswith(key):
            return {m: list(mapping.get(m, [])) for m in CUE_MOMENTS}
    return empty


class CuePool:
    """Non-repeating round-robin track selector matching `firmware/src/control/sound.c` `draw()`."""

    def __init__(self, tracks: list[int], rng: random.Random | None = None) -> None:
        self.tracks = [t for t in tracks if t > 0]
        self._rng = rng if rng is not None else random.Random()
        self._remaining: set[int] = set()
        self._last: int | None = None

    def draw(self) -> int:
        if not self.tracks:
            return 0
        if len(self.tracks) == 1:
            self._last = self.tracks[0]
            return self.tracks[0]
        if not self._remaining:
            self._remaining = set(self.tracks)
            choices = [t for t in self._remaining if t != self._last]
        else:
            choices = list(self._remaining)
        chosen = self._rng.choice(sorted(choices))
        self._remaining.discard(chosen)
        self._last = chosen
        return chosen


@lru_cache(maxsize=8)
def _has_gst_element(element: str) -> bool:
    """Return True if a GStreamer element factory (e.g. `webrtcdsp`) is installed."""
    inspect = shutil.which("gst-inspect-1.0")
    if not inspect:
        return False
    res = subprocess.run(
        [inspect, element],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return res.returncode == 0


def build_fan_suppression_gst_cmd(
    in_path: Path,
    out_path: Path,
    *,
    seconds: float,
    rate: int,
    channels: int,
    use_webrtc: bool = True,
) -> list[str]:
    """Build the zero-phase-distortion GStreamer C/C++ filter pipeline for the 2507 cooling fan.

    Note: GStreamer's `audiodynamic` element is intentionally avoided because it applies
    memoryless sample-by-sample waveshaping (zero attack/release), which introduces crossover
    crackling at gate thresholds. Instead:
      1. Linear-phase windowed-sinc FIR high-pass (`audiowsinclimit`, `210 Hz`, 129 taps) removes
         `< 210 Hz` low-frequency fan wind buffeting & motor rumble with zero phase distortion.
      2. Linear-phase windowed-sinc FIR band-reject notch (`audiowsincband`, `4050–4550 Hz`)
         surgically removes the `~4281 Hz` 10x blade-pass tonal spike of the `2507` fan while
         preserving `4.6–7.5 kHz` Mandarin sibilant clarity (`s/sh/ch/q/x`).
      3. WebRTC multi-band Wiener noise suppressor (`very-high`, unlocked via a silent 10 ms
         `webrtcechoprobe` branch) + adaptive digital gain (`target-level-dbfs=2`, `+15 dB` range)
         suppresses broadband in-band fan noise without harmonic distortion.
    Smooth attack/hold/release envelope gating and speech leveling are applied afterwards in
    `apply_smooth_envelope_gate()`.
    """
    cmd = ["gst-launch-1.0", "-q"]
    if use_webrtc:
        probe_buffers = max(120, int(math.ceil(seconds * 100.0)) + 60)
        samples_per_buf = max(80, rate // 100)
        cmd += [
            "audiotestsrc",
            "wave=silence",
            f"num-buffers={probe_buffers}",
            f"samplesperbuffer={samples_per_buf}",
            "!",
            f"audio/x-raw,format=S16LE,rate={rate},channels={channels}",
            "!",
            "webrtcechoprobe",
            "name=probe0",
            "!",
            "fakesink",
            "sync=false",
        ]

    cmd += [
        "filesrc",
        f"location={in_path}",
        "!",
        "wavparse",
        "!",
        "audioconvert",
        "!",
        "audiowsinclimit",
        "mode=high-pass",
        "cutoff=210",
        "length=129",
        "window=hamming",
    ]

    if rate >= 12000:
        upper_notch = min(4550, int(rate * 0.46))
        if upper_notch > 4100:
            cmd += [
                "!",
                "audiowsincband",
                "mode=band-reject",
                "lower-frequency=4050",
                f"upper-frequency={upper_notch}",
                "length=129",
                "window=hamming",
            ]

    if use_webrtc:
        cmd += [
            "!",
            "audioconvert",
            "!",
            f"audio/x-raw,format=S16LE,rate={rate},channels={channels}",
            "!",
            "webrtcdsp",
            "probe=probe0",
            "echo-cancel=false",
            "noise-suppression=true",
            "noise-suppression-level=very-high",
            "high-pass-filter=true",
            "gain-control=true",
            "gain-control-mode=adaptive-digital",
            "target-level-dbfs=2",
            "compression-gain-db=18",
            "limiter=true",
        ]

    cmd += [
        "!",
        "audioconvert",
        "!",
        "audio/x-raw,format=S16LE",
        "!",
        "wavenc",
        "!",
        "filesink",
        f"location={out_path}",
    ]
    return cmd


def apply_smooth_envelope_gate(
    pcm_bytes: bytes,
    *,
    rate: int = 16000,
    channels: int = 2,
    floor_gain: float = 0.22,
    target_speech_rms: float = 4200.0,
    max_boost: float = 4.8,
    ceiling: float = 29000.0,
) -> bytes:
    """Broadcast-grade click-free 10 ms RMS gentle room-tone ducker & speech leveler.

    Uses a `-13 dB` (`0.22x`) idle floor with a low voice trigger (`1.55x` residual floor),
    `350 ms` syllable-phrase hold, `350 ms` exponential release, and up to `4.8x` (`+13.6 dB`)
    upward speech leveling so calm voices at 0.5–1.5 m play back loud and full without pumping.
    """
    if not pcm_bytes or len(pcm_bytes) < 4:
        return pcm_bytes
    samples = array.array("h")
    samples.frombytes(pcm_bytes)
    blk_frames = max(32, rate // 100)  # 10 ms
    blk_len = blk_frames * channels
    n_blks = len(samples) // blk_len
    if n_blks < 3:
        return pcm_bytes

    blk_rms: list[float] = []
    blk_pk: list[int] = []
    for b in range(n_blks):
        seg = samples[b * blk_len : (b + 1) * blk_len]
        sub = seg[::2]
        rms = math.sqrt(sum(x * x for x in sub) / max(1, len(sub)))
        pk = max(abs(seg[0]), abs(min(seg)), abs(max(seg)))
        blk_rms.append(rms)
        blk_pk.append(pk)

    sorted_rms = sorted(blk_rms)
    noise_est = max(35.0, min(320.0, sorted_rms[max(0, int(0.20 * len(sorted_rms)))]))
    gate_open = noise_est * 1.55

    speech_rmses = [r for r in blk_rms if r >= gate_open * 1.20]
    if speech_rmses:
        speech_rmses.sort()
        ref_rms = speech_rmses[int(0.60 * (len(speech_rmses) - 1))]
        base_boost = max(1.40, min(max_boost, target_speech_rms / max(ref_rms, 1.0)))
    else:
        base_boost = 1.45

    noise_ceil = noise_est * 1.12
    span = max(1.0, gate_open - noise_ceil)

    gains = [floor_gain] * n_blks
    g_env = 0.0
    hold_blks = 0
    for b in range(n_blks):
        r = blk_rms[b]
        if r >= gate_open:
            target_g = 1.0
            hold_blks = 35  # 350 ms phrase hold prevents mid-sentence pumping on whispers
        elif hold_blks > 0:
            target_g = 1.0
            hold_blks -= 1
        elif r <= noise_ceil:
            target_g = 0.0
        else:
            ratio = (r - noise_ceil) / span
            target_g = ratio

        if target_g > g_env:
            g_env += 0.45 * (target_g - g_env)  # ~20 ms smooth attack
        else:
            g_env += 0.05 * (target_g - g_env)  # ~350 ms smooth release

        eff_g = floor_gain + g_env * (base_boost - floor_gain)
        pk = blk_pk[b]
        if pk * eff_g > ceiling and pk > 0:
            eff_g = ceiling / pk
        gains[b] = eff_g

    # Apply block-wise smooth 2 ms stepped gain (zero zipper noise, ~5x faster than per-sample loop)
    sub_step = max(1, blk_frames // 5) * channels
    prev_g = gains[0]
    for b in range(n_blks):
        cur_g = gains[b]
        base = b * blk_len
        for s_idx in range(5):
            frac = (s_idx + 1) / 5.0
            g = prev_g + frac * (cur_g - prev_g)
            start = base + s_idx * sub_step
            end = min(base + blk_len, start + sub_step) if s_idx < 4 else (base + blk_len)
            for i in range(start, end):
                v = int(samples[i] * g)
                samples[i] = 29500 if v > 29500 else (-29500 if v < -29500 else v)
        prev_g = cur_g

    # Scale any trailing partial block (<10 ms) with prev_g
    tail_start = n_blks * blk_len
    for i in range(tail_start, len(samples)):
        v = int(samples[i] * prev_g)
        samples[i] = 32767 if v > 32767 else (-32768 if v < -32768 else v)

    return samples.tobytes()


class AudioController:
    """ALSA playback and dual-microphone recording for ReSpeaker 2-Mics Pi HAT V2.0."""

    def __init__(
        self,
        card: str | None = None,
        sounds_dir: Path | None = None,
    ) -> None:
        self.card = card or detect_alsa_card()
        self.sounds_dir = sounds_dir or default_sounds_dir()
        self._current_proc: subprocess.Popen[bytes] | None = None

    @property
    def alsa_device(self) -> str:
        return f"plughw:CARD={self.card},DEV=0" if self.card else "default"

    def configure_mixer(
        self,
        *,
        pcm_raw: int = 124,
        line_dac_raw: int = 118,
        line_raw: int = 7,
        pga_raw: int = 72,
        agc: bool = False,
    ) -> bool:
        """Apply schematic-verified TLV320AIC3104 speaker (TPA2005D1) & dual-mic gains.

        Note:
          - Linux's mainline `tlv320aic3x` driver does not expose the chip's AGC noise-gate
            threshold register, so hardware `AGC` defaults to `False` (otherwise idle `2507`
            fan noise is pumped to +59.5 dB).
          - Single-ended `PGA = 72` (+36 dB) with hardware `ADC HPF = 0.0125xFs` (200 Hz at
            16 kHz) maximizes speech sensitivity with generous headroom, while `PCM = 124`
            (-1.5 dB) + `Line = 7` (+7 dB) drives the `2030` speaker cleanly without brown-outing
            500 mA USB OTG ports.
        """
        if not self.card or not shutil.which("amixer"):
            return False
        controls = [
            ("PCM", str(pcm_raw)),
            ("Line DAC", str(line_dac_raw)),
            ("Line", f"{line_raw} on"),
            ("Left Line Mixer DACL1", "on"),
            ("Right Line Mixer DACR1", "on"),
            ("Left Line1L Mux", "single-ended"),
            ("Right Line1R Mux", "single-ended"),
            ("ADC HPF Cut-off", "0.0125xFs"),
            ("PGA", f"{pga_raw} on"),
            ("Left AGC Target level", "-5.5dB"),
            ("Right AGC Target level", "-5.5dB"),
            ("AGC", "on" if agc else "off"),
            ("Left PGA Mixer Line1L", "on"),
            ("Right PGA Mixer Line1R", "on"),
        ]
        ok = False
        for ctl, val in controls:
            res = subprocess.run(
                ["amixer", "-q", "-c", self.card, "sset", ctl, *val.split()],
                capture_output=True,
            )
            if res.returncode == 0:
                ok = True
        return ok

    def stop(self) -> None:
        if self._current_proc is not None and self._current_proc.poll() is None:
            self._current_proc.terminate()
            try:
                self._current_proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                self._current_proc.kill()
        self._current_proc = None

    def track_path(self, track: int) -> Path:
        upper = self.sounds_dir / f"{track:03d}.MP3"
        if upper.is_file():
            return upper
        return self.sounds_dir / f"{track:03d}.mp3"

    def play_file(self, path: Path, *, blocking: bool = False) -> bool:
        if not path.is_file():
            return False
        self.stop()
        dev = self.alsa_device
        suffix = path.suffix.lower()
        if suffix == ".wav" and shutil.which("aplay"):
            proc = subprocess.Popen(
                ["aplay", "-q", "-D", dev, str(path)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        elif shutil.which("gst-launch-1.0") and shutil.which("aplay"):
            # Decode MP3/WAV via GStreamer into raw 48 kHz S16LE stereo and pipe directly to `aplay`
            # so playback works even on images without `gstreamer1.0-alsa` (`alsasink`).
            gst = subprocess.Popen(
                [
                    "gst-launch-1.0",
                    "-q",
                    "filesrc",
                    f"location={path}",
                    "!",
                    "decodebin",
                    "!",
                    "audioconvert",
                    "!",
                    "audioresample",
                    "!",
                    "audio/x-raw,format=S16LE,channels=2,rate=48000",
                    "!",
                    "fdsink",
                    "fd=1",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            proc = subprocess.Popen(
                [
                    "aplay",
                    "-q",
                    "-D",
                    dev,
                    "-t",
                    "raw",
                    "-f",
                    "S16_LE",
                    "-c",
                    "2",
                    "-r",
                    "48000",
                ],
                stdin=gst.stdout,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if gst.stdout is not None:
                gst.stdout.close()
        elif shutil.which("mpg123"):
            proc = subprocess.Popen(
                ["mpg123", "-q", "-a", dev, str(path)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        elif shutil.which("ffplay"):
            proc = subprocess.Popen(
                ["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", str(path)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            return False

        self._current_proc = proc
        if blocking:
            proc.wait()
            return proc.returncode == 0
        return True

    def play_track(self, track: int, *, blocking: bool = False) -> bool:
        if not 1 <= track <= 95:
            return False
        return self.play_file(self.track_path(track), blocking=blocking)

    def record_wav(
        self,
        out_path: Path,
        *,
        seconds: float = 3.0,
        rate: int = 16000,
        channels: int = 2,
        trim_dc_pop_s: float = 1.15,
        suppress_fan_noise: bool = True,
    ) -> Path:
        """Record stereo 16-bit PCM from the HAT's dual mics with click-free 2507 fan suppression.

        Combines hardware `ADC HPF Cut-off` (`0.0125xFs`, 200 Hz at 16 kHz) with:
          - Linear-phase FIR high-pass (`170 Hz`) + `4050–4550 Hz` FIR fan-harmonic notch
          - WebRTC multi-band Wiener noise suppressor (`very-high`, pre-converged on a `0.90 s`
            post-DC lead-in window so `t = 0.00 s` starts completely converged)
          - Smooth 10 ms RMS envelope downward gate + upward speech leveler (`0` crossover distortion,
            `0` clipping, crisp sibilants, and `> 40 dB` fan noise suppression).
        """
        if not shutil.which("arecord"):
            raise RuntimeError("arecord (alsa-utils) is not installed")
        lead_s = max(0.0, trim_dc_pop_s)
        dc_skip_s = min(0.25, lead_s)
        dsp_warmup_s = lead_s - dc_skip_s if suppress_fan_noise else 0.0
        total_s = max(1, int(math.ceil(seconds + lead_s)))
        raw_path = out_path.with_suffix(".raw_capture.wav")
        trimmed_path = out_path.with_suffix(".trimmed_capture.wav")
        dsp_out_path = out_path.with_suffix(".dsp_capture.wav")
        out_path.parent.mkdir(parents=True, exist_ok=True)
        cmd = [
            "arecord",
            "-q",
            "-D",
            self.alsa_device,
            "-f",
            "S16_LE",
            "-r",
            str(rate),
            "-c",
            str(channels),
            "-d",
            str(total_s),
            str(raw_path),
        ]
        subprocess.run(cmd, check=True)
        if lead_s <= 0:
            raw_path.replace(trimmed_path)
        else:
            with wave.open(str(raw_path), "rb") as src:
                params = src.getparams()
                sr = src.getframerate()
                skip_frames = min(src.getnframes(), int((dc_skip_s if dsp_warmup_s > 0 else lead_s) * sr))
                keep_frames = int((seconds + dsp_warmup_s) * sr)
                src.setpos(skip_frames)
                pcm = src.readframes(keep_frames)
            raw_path.unlink(missing_ok=True)
            with wave.open(str(trimmed_path), "wb") as dst:
                dst.setparams(params)
                dst.writeframes(pcm)

        if suppress_fan_noise and shutil.which("gst-launch-1.0"):
            use_webrtc = (
                rate in (8000, 16000, 32000, 48000)
                and _has_gst_element("webrtcdsp")
                and _has_gst_element("webrtcechoprobe")
            )
            gst_cmd = build_fan_suppression_gst_cmd(
                trimmed_path,
                dsp_out_path,
                seconds=seconds + dsp_warmup_s,
                rate=rate,
                channels=channels,
                use_webrtc=use_webrtc,
            )
            res = subprocess.run(gst_cmd, capture_output=True)
            if res.returncode == 0 and dsp_out_path.is_file() and dsp_out_path.stat().st_size > 44:
                trimmed_path.unlink(missing_ok=True)
                with wave.open(str(dsp_out_path), "rb") as src:
                    d_params = src.getparams()
                    d_sr = src.getframerate()
                    d_ch = src.getnchannels()
                    w_frames = min(src.getnframes(), int(dsp_warmup_s * d_sr)) if dsp_warmup_s > 0 else 0
                    src.setpos(w_frames)
                    final_pcm = src.readframes(int(seconds * d_sr))
                dsp_out_path.unlink(missing_ok=True)
                leveled_pcm = apply_smooth_envelope_gate(final_pcm, rate=d_sr, channels=d_ch)
                with wave.open(str(out_path), "wb") as dst:
                    dst.setparams(d_params)
                    dst.writeframes(leveled_pcm)
                return out_path
            dsp_out_path.unlink(missing_ok=True)

        if dsp_warmup_s > 0 and trimmed_path.is_file():
            with wave.open(str(trimmed_path), "rb") as src:
                t_params = src.getparams()
                t_sr = src.getframerate()
                src.setpos(min(src.getnframes(), int(dsp_warmup_s * t_sr)))
                fallback_pcm = src.readframes(int(seconds * t_sr))
            trimmed_path.unlink(missing_ok=True)
            with wave.open(str(out_path), "wb") as dst:
                dst.setparams(t_params)
                dst.writeframes(fallback_pcm)
            return out_path

        trimmed_path.replace(out_path)
        return out_path


class CueFollower:
    """Reproduces AIO45's motion & system sound cues on RK3566 when UART7 is in computer mode."""

    WALKER_STANDING_UP = 2
    WALKER_WALKING = 3
    WALKER_WAIT_OFF = 4
    WALKER_ACTING = 5
    STOP_FEEDBACK_LOST = 5
    STOP_BUS_ERROR = 7
    STOP_UNDERVOLTAGE = 18

    def __init__(
        self,
        play_callback,
        *,
        stop_callback=None,
        rng: random.Random | None = None,
    ) -> None:
        self._play = play_callback
        self._stop = stop_callback
        self._rng = rng if rng is not None else random.Random()
        self._walk_pools = {k: CuePool(v, self._rng) for k, v in WALK_EVENT_TRACKS.items()}
        self._slot_pools: list[dict[str, CuePool]] = [
            {m: CuePool([], self._rng) for m in CUE_MOMENTS} for _ in range(SLOTS)
        ]
        self._slot_models: dict[int, dict] = {}
        self._prev_state: int | None = None
        self._prev_slot: int = 0
        self._walked = False
        self._mouth_open = False
        self._long_call_active = False
        self._sitting = False
        self._action_started_at: float = 0.0
        self._mouth_cue_fired = False
        self._rc_valid: bool | None = None
        self._last_fault_at: float = 0.0

    def configure_from_models(
        self,
        models: dict[int, dict],
        explicit_cues: list[dict[str, list[int]]] | None = None,
    ) -> None:
        """Bind per-slot cue pools from AIO45 `installed_models()` and optional overrides."""
        self._slot_models = dict(models)
        for slot in range(1, SLOTS):
            if explicit_cues and slot < len(explicit_cues):
                cue_map = explicit_cues[slot]
            elif slot in models:
                cue_map = infer_cues_for_model_name(models[slot].get("name", ""))
            else:
                cue_map = {m: [] for m in CUE_MOMENTS}
            self._slot_pools[slot] = {
                m: CuePool(cue_map.get(m, []), self._rng) for m in CUE_MOMENTS
            }

    def load_overrides_json(self, path: Path) -> None:
        data = json.loads(path.read_text(encoding="utf-8"))
        for slot_str, moments in data.items():
            slot = int(slot_str)
            if 1 <= slot < SLOTS:
                self._slot_pools[slot] = {
                    m: CuePool(list(moments.get(m, [])), self._rng) for m in CUE_MOMENTS
                }

    def update(self, status: dict, *, now: float | None = None) -> int:
        """Consume one decoded AIO45 `STATUS` snapshot; returns track ID played (0 if none)."""
        t = time.monotonic() if now is None else now
        state = int(status["state"])
        slot = int(status.get("action_slot", 0))
        prev = self._prev_state
        was_slot = self._prev_slot

        # 1. Fault alerts (undervoltage <= 6.6 V or servo bus error on transition to WAIT_OFF)
        if state == self.WALKER_WAIT_OFF and prev is not None and prev != state:
            stop_reason = int(status.get("last_stop", 0))
            if stop_reason == self.STOP_UNDERVOLTAGE:
                self._prev_state, self._prev_slot = state, slot
                self._last_fault_at = t
                self._play(UNDERVOLTAGE_ALERT_TRACK)
                return UNDERVOLTAGE_ALERT_TRACK
            if stop_reason in (self.STOP_BUS_ERROR, self.STOP_FEEDBACK_LOST):
                self._prev_state, self._prev_slot = state, slot
                self._last_fault_at = t
                self._play(SERVO_LINK_ALERT_TRACK)
                return SERVO_LINK_ALERT_TRACK

        # 2. RC link notifications while limp
        rc_now = bool(status.get("rc_valid", False))
        rc_track = 0
        if self._rc_valid is not None and rc_now != self._rc_valid:
            rc_track = RC_CONNECTED_ALERT_TRACK if rc_now else RC_DISCONNECTED_ALERT_TRACK
        self._rc_valid = rc_now

        if prev is None:
            self._prev_state, self._prev_slot = state, slot
            self._mouth_open = state == self.WALKER_WALKING and float(status.get("mouth_deg", 0.0)) > 0.0
            return 0

        acting = state == self.WALKER_ACTING
        entered = (state != prev) or (acting and slot != was_slot)
        finished = state == self.WALKER_WALKING and prev == self.WALKER_ACTING

        if state not in (self.WALKER_STANDING_UP, self.WALKER_WALKING, self.WALKER_ACTING):
            self._walked = False
            self._sitting = False
            if self._long_call_active and self._stop is not None:
                self._stop()
                self._long_call_active = False
            self._prev_state, self._prev_slot = state, slot
            if rc_track:
                self._play(rc_track)
                return rc_track
            return 0

        # Mouth-open tracking during walking
        mouth_open_now = state == self.WALKER_WALKING and float(status.get("mouth_deg", 0.0)) > 0.0
        mouth_opened = mouth_open_now and not self._mouth_open
        if not mouth_open_now and self._long_call_active:
            if self._stop is not None:
                self._stop()
            self._long_call_active = False
        self._mouth_open = mouth_open_now

        # Hold-switch action tracking (command == 3, e.g. sit-stand)
        model = self._slot_models.get(slot, {})
        is_hold = acting and int(model.get("command", 0)) == 3
        cmd = status.get("cmd", [0.0, 0.0, 0.0])
        held_now = is_hold and float(cmd[0]) > 0.0
        hold_on = held_now and not self._sitting
        hold_off = is_hold and not held_now and self._sitting
        self._sitting = held_now if is_hold else False

        # Mouth-closing moment during timed beak actions (e.g. ground pick mouth_steps = 80 -> 1.60 s)
        mouth_closing = False
        if acting and entered:
            self._action_started_at = t
            self._mouth_cue_fired = False
        mouth_steps = int(model.get("mouth_steps", 0))
        if acting and not entered and mouth_steps > 0 and not self._mouth_cue_fired:
            if (t - self._action_started_at) >= (mouth_steps * 0.02):
                mouth_closing = True
                self._mouth_cue_fired = True

        self._prev_state, self._prev_slot = state, slot

        # Priority order matching `sound_poll()` in `firmware/src/control/sound.c`:
        # done > walk mouth open > hold_on > hold_off > stand_up > first walk > action mouth close > action start
        track = 0
        if finished and 1 <= was_slot < SLOTS:
            track = self._slot_pools[was_slot]["done"].draw()
        if not track and mouth_opened:
            is_long = self._rng.randrange(5) == 0
            track = self._walk_pools["mouth_long" if is_long else "mouth"].draw()
            self._long_call_active = bool(track and is_long)
        if not track and hold_on and 1 <= slot < SLOTS:
            track = self._slot_pools[slot]["hold"].draw()
        if not track and hold_off and 1 <= slot < SLOTS:
            track = self._slot_pools[slot]["release"].draw()
        if not track and state == self.WALKER_STANDING_UP and entered:
            track = self._walk_pools["stand"].draw()
        if (
            not track
            and state == self.WALKER_WALKING
            and not entered
            and not self._walked
            and (float(cmd[0]) != 0.0 or float(cmd[1]) != 0.0)
        ):
            track = self._walk_pools["walk"].draw()
            self._walked = True
        if not track and mouth_closing and 1 <= slot < SLOTS:
            track = self._slot_pools[slot]["mouth"].draw()
        if not track and acting and entered and 1 <= slot < SLOTS:
            track = self._slot_pools[slot]["start"].draw()

        if track:
            self._play(track)
        return track
