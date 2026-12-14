"""Unit tests for RK3566 peripheral discovery (ALSA, I2C, Camera) and ToF grid logic."""
from __future__ import annotations

from pathlib import Path
import sys

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from oxduck_radxa.audio import (  # noqa: E402
    AudioController,
    apply_smooth_envelope_gate,
    build_fan_suppression_gst_cmd,
    detect_alsa_card,
    infer_cues_for_model_name,
)
from oxduck_radxa.camera import (  # noqa: E402
    SoftwareAutoExposure,
    compute_scene_luma,
    detect_rkisp_video_device,
    is_imx219_bound,
)
from oxduck_radxa.tof import (  # noqa: E402
    TofFrame,
    detect_tof_i2c_bus,
    find_hat_codec_i2c_bus,
    find_pin3_5_i2c_bus,
    rotate_grid_cw,
)


def test_audio_controller_resolves_uppercase_and_lowercase_mp3(tmp_path: Path):
    (tmp_path / "028.MP3").write_bytes(b"ID3")
    ctrl = AudioController(card="aic3104", sounds_dir=tmp_path)
    assert ctrl.track_path(28) == tmp_path / "028.MP3"
    assert ctrl.track_path(1).name == "001.mp3"


def test_fan_suppression_gst_cmd_supports_webrtc_and_fallback(tmp_path: Path):
    import array
    import math

    src = tmp_path / "in.wav"
    dst = tmp_path / "out.wav"
    cmd_webrtc = build_fan_suppression_gst_cmd(
        src, dst, seconds=3.0, rate=16000, channels=2, use_webrtc=True
    )
    joined_w = " ".join(cmd_webrtc)
    assert "webrtcechoprobe name=probe0" in joined_w
    assert "webrtcdsp probe=probe0" in joined_w
    assert "noise-suppression-level=very-high" in joined_w
    assert "audiowsinclimit mode=high-pass cutoff=210" in joined_w
    assert "audiowsincband mode=band-reject lower-frequency=4050" in joined_w
    assert "audiodynamic" not in joined_w

    cmd_fb = build_fan_suppression_gst_cmd(
        src, dst, seconds=3.0, rate=16000, channels=2, use_webrtc=False
    )
    assert "webrtcdsp" not in " ".join(cmd_fb)

    # Verify smooth envelope gate attenuates idle floor while boosting speech without clipping
    sr = 16000
    buf = array.array("h")
    # 0.5s idle noise (~90 amplitude) + 0.5s quiet speech (2500 amplitude, 400 Hz)
    for n in range(sr // 2):
        v = 85 if (n % 2 == 0) else -85
        buf.extend((v, v))
    for n in range(sr // 2):
        v = int(2500 * math.sin(2 * math.pi * 400 * n / sr))
        buf.extend((v, v))
    out_bytes = apply_smooth_envelope_gate(buf.tobytes(), rate=sr, channels=2)
    out = array.array("h")
    out.frombytes(out_bytes)
    idle_out = out[: (sr // 4) * 2]
    sp_out = out[(sr // 2 + sr // 8) * 2 :]
    idle_rms = math.sqrt(sum(x * x for x in idle_out) / len(idle_out))
    sp_rms = math.sqrt(sum(x * x for x in sp_out) / len(sp_out))
    assert idle_rms < 25.0
    assert sp_rms > 2500.0
    assert max(abs(x) for x in out) <= 29500


def test_detect_alsa_card_supports_both_overlay_names():
    armbian_cards = (
        " 0 [rockchiphdmi0  ]: rockchip-hdmi0 - rockchip-hdmi0\n"
        " 1 [aic3104        ]: aic3104 - aic3104\n"
    )
    rsdk_cards = (
        " 0 [rockchiphdmi0  ]: rockchip-hdmi0 - rockchip-hdmi0\n"
        " 1 [seeed2micvoicec]: seeed-2mic-voic - seeed-2mic-voicecard\n"
    )
    assert detect_alsa_card(armbian_cards) == "aic3104"
    assert detect_alsa_card(rsdk_cards) == "seeed2micvoicec"
    assert detect_alsa_card(" 0 [rockchiphdmi0]: rockchip-hdmi0\n") is None


def test_infer_cues_for_model_name():
    assert infer_cues_for_model_name("pick ox1120_7500")["start"] == [38, 43, 29]
    assert infer_cues_for_model_name("tremendous70")["start"] == []
    assert infer_cues_for_model_name("giggle_v2")["start"] == [95]


def test_sysfs_i2c_and_camera_discovery(tmp_path: Path):
    i2c_root = tmp_path / "i2c"
    (i2c_root / "i2c-0").mkdir(parents=True)
    (i2c_root / "i2c-0" / "name").write_text("rk3x-i2c\n")
    (i2c_root / "i2c-7").mkdir(parents=True)
    (i2c_root / "i2c-7" / "name").write_text("i2c-pin3-5\n")
    (i2c_root / "2-0010").mkdir(parents=True)
    (i2c_root / "2-0010" / "name").write_text("imx219\n")

    assert find_pin3_5_i2c_bus(i2c_root) == 7
    # Device-tree nodes can exist even when the physical sensor is unplugged.
    assert is_imx219_bound(i2c_root) is False
    (i2c_root / "2-0010" / "driver").mkdir()
    assert is_imx219_bound(i2c_root) is True

    # Fallback when header pins 3/5 run on hardware i2c-3 alongside TLV320AIC3104 (3-0018)
    hw_i2c_root = tmp_path / "i2c_hw"
    (hw_i2c_root / "3-0018").mkdir(parents=True)
    dev_root = tmp_path / "dev"
    dev_root.mkdir()
    (dev_root / "i2c-3").write_text("")
    assert find_hat_codec_i2c_bus(hw_i2c_root) == 3
    assert detect_tof_i2c_bus(hw_i2c_root, dev_root) == 3

    v4l_root = tmp_path / "v4l"
    (v4l_root / "video8").mkdir(parents=True)
    (v4l_root / "video8" / "name").write_text("rkisp-statistics\n")
    (v4l_root / "video0").mkdir(parents=True)
    (v4l_root / "video0" / "name").write_text("rkisp_mainpath\n")
    assert detect_rkisp_video_device(v4l_root) in ("/dev/video0", str(Path("/dev/video-camera0").resolve()))


def test_tof_frame_center_obstacle_detection():
    # 4x4 grid: corner has close reading 80 mm (ignored when center_only=True),
    # center 2x2 has 180 mm valid reading -> triggers obstacle_ahead(220).
    dists = [
        120, 500, 500, 500,
        500, 350, 180, 500,
        500, 400, 100, 500,
        500, 500, 500, 500,
    ]
    # Mark cell (2,2)=100mm as invalid status 0 so nearest valid center cell is 180 mm
    stats = [
        5, 5, 5, 5,
        5, 5, 5, 5,
        5, 5, 0, 5,
        5, 5, 5, 5,
    ]
    frame = TofFrame(resolution=4, distances_mm=dists, statuses=stats)
    assert frame.nearest_mm(center_only=True) == 180
    assert frame.nearest_mm(center_only=False) == 120
    assert frame.obstacle_ahead(220) is True
    assert frame.obstacle_ahead(150) is False
    assert "?" in frame.format_grid()


def test_tof_frame_rotation_and_bezel_crosstalk_filtering():
    # Sub-100mm cover-window crosstalk (e.g. 12/29/35/80 mm) is ignored, while status 4/13 room targets are accepted.
    dists = [
        12, 12, 1850, 1900,
        12, 29, 1880, 1920,
        10, 80, 1400, 1450,
        8,  11, 310,  1350,
    ]
    stats = [
        5, 255, 13, 4,
        5, 5,   13, 13,
        5, 5,   13, 4,
        255, 255, 4, 13,
    ]
    raw = TofFrame(resolution=4, distances_mm=dists, statuses=stats)
    # 29 mm & 80 mm in center 2x2 must be rejected as <100 mm cover crosstalk; 1400 mm (status 13) is nearest center
    assert raw.nearest_mm(center_only=True) == 1400
    assert raw.nearest_mm(center_only=False) == 310
    assert raw.obstacle_ahead(220) is False

    # Verify 90 deg CW + 270 deg CW inverse identity and corner mapping
    seq16 = list(range(16))
    r90 = rotate_grid_cw(seq16, 4, 90)
    assert r90[0:4] == [12, 8, 4, 0]
    assert rotate_grid_cw(r90, 4, 270) == seq16
    assert rotate_grid_cw(rotate_grid_cw(seq16, 4, 180), 4, 180) == seq16


def test_tof_temporal_filter_drops_single_frame_spikes():
    from oxduck_radxa.tof import TofTemporalFilter

    f = TofTemporalFilter(window=3)
    base = [255] * 16
    d_spike = [0] * 16
    d_spike[5] = 434
    s_spike = list(base)
    s_spike[5] = 4
    d_steady = [0] * 16
    d_steady[6] = 1000
    s_steady = list(base)
    s_steady[6] = 13
    f.push(TofFrame(4, d_spike, s_spike))
    f.push(TofFrame(4, d_steady, s_steady))
    out = f.push(TofFrame(4, d_steady, s_steady))
    # 1-of-3 spike at zone 5 dropped; 2-of-3 steady 1000 mm at zone 6 kept
    assert out.statuses[5] == 255
    assert out.distances_mm[6] == 1000 and out.statuses[6] == 5


def test_software_auto_exposure_backlight_compensation_and_convergence():
    # 20% ceiling LED lamp at 255 + 80% dark room at 25 -> trimmed scene luma must reflect the dark room (25), not 71!
    y_plane = bytes([255] * 200 + [25] * 800)
    luma = compute_scene_luma(y_plane)
    assert 24.5 <= luma <= 25.5

    ae = SoftwareAutoExposure(exposure=159, analogue_gain=256)
    c1 = ae.step(luma)
    assert c1 is not None
    # Shutter increases first before analogue gain leaves 1.0x (256)
    assert c1.exposure > 159
    assert c1.analogue_gain == 256

    # Converges smoothly in a dark scene without exceeding HARD_LINES (1200)
    for _ in range(40):
        ae.step(12.0)
    top = ae.current_controls()
    assert top.exposure == 1200
    assert top.analogue_gain == 11 * 256
