"""`oxduck-radxa` command-line interface for the Oxbot Duck RK3566 companion brain."""
from __future__ import annotations

import argparse
import asyncio
from pathlib import Path
import platform
import signal
import sys
import time

from .aio45 import DEFAULT_UART_BAUD, DEFAULT_UART_PORT, Aio45Client, DriveSession, find_aio45_port
from .audio import AudioController, CueFollower, detect_alsa_card
from .camera import CameraCapture, detect_rkisp_video_device, is_imx219_bound
from .ble_gateway import start_ble_companion_service
from .gateway import (
    CameraStreamManager,
    CompanionApi,
    CompanionGatewayServer,
    ReSpeakerSoundEmulator,
    TofManager,
    UartMultiplexer,
    list_lan_ipv4,
)
from .protocol import BUS_USERS, STATES, STOPS, BridgeError
from .tof import TofSensor, detect_tof_i2c_bus, find_pin3_5_i2c_bus, probe_vl53l5cx


def _read_first_line(path: str) -> str | None:
    p = Path(path)
    if not p.is_file():
        return None
    try:
        return p.read_text(encoding="utf-8", errors="replace").splitlines()[0].strip()
    except OSError:
        return None


def _soc_temp_c() -> float | None:
    for z in sorted(Path("/sys/class/thermal").glob("thermal_zone*")):
        t = _read_first_line(str(z / "type"))
        if t and "soc" in t:
            raw = _read_first_line(str(z / "temp"))
            if raw and raw.lstrip("-").isdigit():
                return int(raw) / 1000.0
    return None


def cmd_doctor(args: argparse.Namespace) -> int:
    print("=== Oxbot Duck RK3566 Companion Hardware Doctor ===")
    os_pretty = "unknown"
    os_rel = Path("/etc/os-release")
    if os_rel.is_file():
        for line in os_rel.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("PRETTY_NAME="):
                os_pretty = line.split("=", 1)[1].strip('"')
                break
    temp = _soc_temp_c()
    cpu_khz = _read_first_line("/sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq")
    npu_hz = _read_first_line("/sys/class/devfreq/fde40000.npu/cur_freq")
    print(f"[系统] {os_pretty} | 内核 {platform.release()} ({platform.machine()})")
    metrics = []
    if temp is not None:
        metrics.append(f"SoC 温度 {temp:.1f}°C")
    if cpu_khz and cpu_khz.isdigit():
        metrics.append(f"CPU {int(cpu_khz) // 1000} MHz")
    if npu_hz and npu_hz.isdigit():
        metrics.append(f"NPU {int(npu_hz) // 1_000_000} MHz")
    if metrics:
        print(f"[算力与温控] {' | '.join(metrics)}")

    # 1. USB-C FUSB302 & Software I2C on pins 3/5
    fusb = Path("/sys/bus/i2c/devices/3-0022").exists()
    sw_bus = find_pin3_5_i2c_bus()
    print(
        f"[I2C 总线] 3/5 脚软件 I2C: {f'i2c-{sw_bus}' if sw_bus is not None else '未启用 (建议运行 sudo ./install.sh)'} "
        f"| 板载 USB-C FUSB302 (3-0022): {'正常在线' if fusb else '未绑定'}"
    )

    # 2. Audio HAT
    card = detect_alsa_card()
    audio = AudioController(card=card)
    bank_ok = audio.track_path(1).is_file() and audio.track_path(95).is_file()
    print(
        f"[双麦声卡 HAT] {'已识别 ALSA 声卡 ' + card if card else '未识别 TLV320AIC3104 声卡'} "
        f"| 95 段出厂音库 ({audio.sounds_dir}): {'就绪' if bank_ok else '未找到'}"
    )

    # 3. Camera
    vdev = detect_rkisp_video_device()
    cam_bound = is_imx219_bound()
    print(
        f"[CSI 摄像头] IMX219 (2-0010): {'已识别' if cam_bound else '未检测到传感器'} "
        f"| ISP 节点: {vdev or '无'}"
    )

    # 4. VL53L5CX ToF
    tof_bus = args.i2c_bus if args.i2c_bus is not None else detect_tof_i2c_bus()
    if Path(f"/dev/i2c-{tof_bus}").exists():
        alive, msg = probe_vl53l5cx(tof_bus)
        print(f"[ToF 测距] {'就绪' if alive else '未应答'} — {msg}")
    else:
        print(f"[ToF 测距] /dev/i2c-{tof_bus} 不存在")

    # 5. UART4 -> FLOW AIO45
    port = args.port or find_aio45_port()
    if not Path(port).exists():
        print(f"[AIO45 串口] {port} 尚未启用（启用 rk3568-uart4-m1 并重启后出现）")
    else:
        try:
            with Aio45Client(port=port, baud=args.baud, timeout=0.35) as client:
                info = client.info()
                st = client.status()
                bat = f"{st['battery_mv'] / 1000:.2f} V" if st["battery_mv"] else "未知"
                print(
                    f"[AIO45 串口] 已连通 {port} @ {args.baud} baud — "
                    f"{info.board} 固件 {info.firmware} (SN {info.serial[:8]}…) | "
                    f"状态: {STATES.get(st['state'], st['state'])} | 电池: {bat}"
                )
        except BridgeError as exc:
            print(
                f"[AIO45 串口] {port} 节点存在但未收到主控回复 ({exc}) — "
                "请确认 AIO45 已上电、背面 GPS 座已设为外接电脑 1.5 Mbaud 且 T7/R7 接在 16/18 脚"
            )
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    port = args.port or find_aio45_port()
    with Aio45Client(port=port, baud=args.baud) as client:
        info = client.info()
        st = client.status()
        models = client.installed_models(st)
    bat = f"{st['battery_mv'] / 1000:.2f} V" if st["battery_mv"] else "未读到"
    stop_note = f"（上次停止：{STOPS.get(st['last_stop'], st['last_stop'])}）" if st["last_stop"] else ""
    print(f"主控：{info.board} | 固件 {info.firmware} | 序列号 {info.serial}")
    print(f"状态：{STATES.get(st['state'], st['state'])}{stop_note}")
    print(f"总线控制权：{BUS_USERS.get(st['bus_user'], st['bus_user'])} | 电池：{bat}")
    tilt = f"{st['tilt_deg']:.1f}°" if st["tilt_deg"] is not None else "—"
    print(
        f"指令：vx={st['cmd'][0]:+.2f} vy={st['cmd'][1]:+.2f} wz={st['cmd'][2]:+.2f} | "
        f"嘴角：{st['mouth_deg']:.0f}° | 机身倾角：{tilt}"
    )
    if models:
        slots_str = ", ".join(f"[{s}] {m['name']}" for s, m in sorted(models.items()))
        print(f"已装模型槽：{slots_str}")
    return 0


def cmd_drive(args: argparse.Namespace) -> int:
    port = args.port or find_aio45_port()
    with Aio45Client(port=port, baud=args.baud) as client:
        if args.disarm:
            client.disarm()
            print("已发送 DISARM 广播松力。")
            return 0
        with DriveSession(client) as drv:
            drv.stand_up()
            print("正在平滑站起 (3.0 s)...")
            time.sleep(3.2)
            drv.set_velocity(forward=args.forward, left=args.left, turn=args.turn)
            drv.set_mouth(args.mouth)
            if args.slot:
                drv.trigger_slot(args.slot)
            print(
                f"保持指令 {args.seconds:.1f} s: forward={args.forward} left={args.left} "
                f"turn={args.turn} mouth={args.mouth} slot={args.slot}"
            )
            time.sleep(max(0.2, args.seconds))
            drv.sit_limp()
            time.sleep(0.25)
    print("已结束遥控并安全松力。")
    return 0


def cmd_bridge_audio(args: argparse.Namespace) -> int:
    port = args.port or find_aio45_port()
    audio = AudioController(card=args.card, sounds_dir=Path(args.sounds_dir) if args.sounds_dir else None)
    audio.configure_mixer()
    stop_flag = False

    def _handle_sig(*_: object) -> None:
        nonlocal stop_flag
        stop_flag = True

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    follower = CueFollower(
        play_callback=lambda trk: audio.play_track(trk, blocking=False),
        stop_callback=audio.stop,
    )
    if args.cues_json:
        follower.load_overrides_json(Path(args.cues_json))

    print(
        f"启动 AIO45 -> RK3566 动作配音同步服务 (串口 {port} @ {args.baud}, "
        f"声卡 {audio.card or 'default'}, 音库 {audio.sounds_dir})"
    )
    while not stop_flag:
        try:
            with Aio45Client(port=port, baud=args.baud, timeout=0.35) as client:
                st = client.status()
                models = client.installed_models(st)
                cues_reply = client.read_sound_cues()
                follower.configure_from_models(
                    models,
                    explicit_cues=cues_reply["cues"] if cues_reply else None,
                )
                if args.cues_json:
                    follower.load_overrides_json(Path(args.cues_json))
                last_model_refresh = time.monotonic()
                while not stop_flag:
                    st = client.status()
                    follower.update(st)
                    if time.monotonic() - last_model_refresh >= 10.0 and st["state"] in (0, 1, 4):
                        models = client.installed_models(st)
                        follower.configure_from_models(models)
                        if args.cues_json:
                            follower.load_overrides_json(Path(args.cues_json))
                        last_model_refresh = time.monotonic()
                    time.sleep(0.04)
        except BridgeError as exc:
            if not stop_flag:
                print(f"[等待主控板] {exc}", file=sys.stderr)
                time.sleep(1.5)
        except OSError as exc:
            if not stop_flag:
                print(f"[等待串口 {port}] {exc}", file=sys.stderr)
                time.sleep(2.0)
    audio.stop()
    return 0


def cmd_audio_test(args: argparse.Namespace) -> int:
    audio = AudioController(card=args.card, sounds_dir=Path(args.sounds_dir) if args.sounds_dir else None)
    audio.configure_mixer()
    print(f"使用声卡：{audio.alsa_device}")
    if args.track:
        ok = audio.play_track(args.track, blocking=True)
        print(f"播放出厂音库第 {args.track:03d} 首：{'成功' if ok else '失败'}")
    if args.record:
        out = audio.record_wav(Path(args.record), seconds=args.seconds)
        print(f"已录制双麦音频（已去除上电直流冲击）：{out} ({out.stat().st_size} bytes)")
    return 0


def cmd_snap(args: argparse.Namespace) -> int:
    cam = CameraCapture(device=args.device)
    out = cam.capture_jpeg(Path(args.out), width=args.width, height=args.height)
    print(f"已抓取 JPEG 画面：{out} ({out.stat().st_size} bytes)")
    return 0


def cmd_tof(args: argparse.Namespace) -> int:
    with TofSensor(bus=args.bus, resolution=args.res, hz=args.hz) as tof:
        for i in range(1, args.frames + 1):
            frame = tof.read_frame()
            nearest = frame.nearest_mm(center_only=True)
            print(f"Frame {i}/{args.frames} (中心最近距离: {f'{nearest} mm' if nearest else '无目标'})")
            print(frame.format_grid())
    return 0


def cmd_gateway(args: argparse.Namespace) -> int:
    """Run the unified LAN (HTTP + WebSocket) & BLE (`0xABF0`) Dashboard gateway daemon."""
    port = args.port or find_aio45_port()
    audio = AudioController(card=args.card, sounds_dir=Path(args.sounds_dir) if args.sounds_dir else None)
    audio.configure_mixer()
    follower = CueFollower(
        play_callback=lambda trk: audio.play_track(trk, blocking=False),
        stop_callback=audio.stop,
    )
    sound = ReSpeakerSoundEmulator(audio, follower)
    mux = UartMultiplexer(port=port, baud=args.baud, sound_emulator=sound)
    cam = CameraStreamManager(device=args.camera_device)
    tof = TofManager()
    api = CompanionApi(mux, sound, cam, tof, http_port=args.http_port)
    srv = CompanionGatewayServer(api, host=args.host, port=args.http_port)

    async def _serve() -> None:
        await srv.start()
        ble_bus = None
        if not args.no_ble:
            ble_bus = await start_ble_companion_service(api, local_name=args.ble_name)
        ips = list_lan_ipv4()
        urls = ", ".join(f"http://{ip}:{args.http_port}" for ip in ips) or f"http://{args.host}:{args.http_port}"
        print(
            f"[Oxbot Duck RK3566 API Gateway] 硬件接口与 WebSocket 网关已启动：{urls}\n"
            f"  AIO45 串口: {port} @ {args.baud} | 声卡: {audio.card or 'none'} | "
            f"蓝牙网关: {'已开启 (' + args.ble_name + ')' if ble_bus else '未开启'}"
        )
        stop_ev = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop_ev.set)
            except NotImplementedError:
                pass
        await stop_ev.wait()
        if ble_bus is not None:
            ble_bus.disconnect()
        await srv.stop()

    asyncio.run(_serve())
    return 0


def cmd_demo_avoid(args: argparse.Namespace) -> int:
    """Closed-loop perception demo: walk forward and turn + quack when ToF detects an obstacle."""
    port = args.port or find_aio45_port()
    audio = AudioController()
    audio.configure_mixer()
    with Aio45Client(port=port, baud=args.baud) as client, TofSensor(bus=args.bus, resolution=4, hz=15) as tof:
        with DriveSession(client) as drv:
            drv.stand_up()
            print("站起准备避障行走...")
            time.sleep(3.2)
            end_at = time.monotonic() + args.seconds
            turning_until = 0.0
            while time.monotonic() < end_at:
                frame = tof.read_frame(timeout=0.5)
                now = time.monotonic()
                if now < turning_until:
                    drv.set_velocity(forward=0, left=0, turn=55)
                elif frame.obstacle_ahead(args.threshold_mm):
                    nearest = frame.nearest_mm(center_only=True)
                    print(f"检测到前方障碍 ({nearest} mm <= {args.threshold_mm} mm) -> 鸣叫并原地转向")
                    audio.play_track(28, blocking=False)
                    turning_until = now + 1.2
                    drv.set_velocity(forward=0, left=0, turn=55)
                else:
                    drv.set_velocity(forward=args.speed, left=0, turn=0)
            drv.sit_limp()
            time.sleep(0.25)
    return 0


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--port", default=argparse.SUPPRESS, help=f"AIO45 serial port (default: {DEFAULT_UART_PORT})")
    common.add_argument("--baud", type=int, default=argparse.SUPPRESS, help="AIO45 UART baud rate (default: 1500000)")

    ap = argparse.ArgumentParser(
        prog="oxduck-radxa",
        description="Oxbot Duck RK3566 (Radxa ZERO 3W) companion brain CLI & AIO45 bridge",
    )
    ap.add_argument("--port", default=None, help=f"AIO45 serial port (default: {DEFAULT_UART_PORT})")
    ap.add_argument("--baud", type=int, default=DEFAULT_UART_BAUD, help="AIO45 UART baud rate (default: 1500000)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_doc = sub.add_parser("doctor", parents=[common], help="check RK3566 overlays, ALSA HAT, camera, ToF, and AIO45 UART link")
    p_doc.add_argument("--i2c-bus", type=int, default=None)
    p_doc.set_defaults(func=cmd_doctor)

    p_st = sub.add_parser("status", parents=[common], help="read live FLOW AIO45 firmware info, gait state, battery, and slots")
    p_st.set_defaults(func=cmd_status)

    p_drv = sub.add_parser("drive", parents=[common], help="drive FLOW AIO45 over UART4 at 10 Hz (or send --disarm)")
    p_drv.add_argument("--forward", type=int, default=0, help="-100..100")
    p_drv.add_argument("--left", type=int, default=0, help="-100..100")
    p_drv.add_argument("--turn", type=int, default=0, help="-100..100")
    p_drv.add_argument("--mouth", action="store_true", help="open beak while driving")
    p_drv.add_argument("--slot", type=int, default=0, help="trigger action slot 1..14")
    p_drv.add_argument("--seconds", type=float, default=2.0)
    p_drv.add_argument("--disarm", action="store_true", help="immediately release all servo torque")
    p_drv.set_defaults(func=cmd_drive)

    p_ba = sub.add_parser("bridge-audio", parents=[common], help="daemon: play AIO45 motion duck calls & alerts on ReSpeaker HAT")
    p_ba.add_argument("--card", default=None)
    p_ba.add_argument("--sounds-dir", default=None)
    p_ba.add_argument("--cues-json", default=None, help="optional slot->moment track override JSON")
    p_ba.set_defaults(func=cmd_bridge_audio)

    p_at = sub.add_parser("audio-test", parents=[common], help="configure ALSA mixer, play a factory track, or record dual mics")
    p_at.add_argument("--card", default=None)
    p_at.add_argument("--sounds-dir", default=None)
    p_at.add_argument("--track", type=int, default=28, help="factory track 1..95 (0 to skip playback)")
    p_at.add_argument("--record", default=None, help="output WAV path for dual-mic capture")
    p_at.add_argument("--seconds", type=float, default=3.0)
    p_at.set_defaults(func=cmd_audio_test)

    p_cam = sub.add_parser("snap", parents=[common], help="capture a JPEG snapshot from the head IMX219 camera")
    p_cam.add_argument("--device", default=None)
    p_cam.add_argument("--width", type=int, default=1920)
    p_cam.add_argument("--height", type=int, default=1080)
    p_cam.add_argument("--out", default="camera_snap.jpg")
    p_cam.set_defaults(func=cmd_snap)

    p_tof = sub.add_parser("tof", parents=[common], help="read VL53L5CX multi-zone ToF distance grids")
    p_tof.add_argument("--bus", type=int, default=None)
    p_tof.add_argument("--res", type=int, choices=(4, 8), default=4)
    p_tof.add_argument("--hz", type=int, default=15)
    p_tof.add_argument("--frames", type=int, default=5)
    p_tof.set_defaults(func=cmd_tof)

    p_gw = sub.add_parser("gateway", parents=[common], help="daemon: unified LAN (HTTP/WebSocket API) + BLE 0xABF0 gateway")
    p_gw.add_argument("--host", default="0.0.0.0")
    p_gw.add_argument("--http-port", type=int, default=8080)
    p_gw.add_argument("--card", default=None)
    p_gw.add_argument("--sounds-dir", default=None)
    p_gw.add_argument("--camera-device", default=None)
    p_gw.add_argument("--ble-name", default="Oxbot Duck RK3566")
    p_gw.add_argument("--no-ble", action="store_true", help="disable BlueZ BLE GATT bridge")
    p_gw.set_defaults(func=cmd_gateway)

    p_av = sub.add_parser("demo-avoid", parents=[common], help="closed-loop ToF obstacle avoidance walking demo")
    p_av.add_argument("--bus", type=int, default=None)
    p_av.add_argument("--threshold-mm", type=int, default=220)
    p_av.add_argument("--speed", type=int, default=45, help="forward percentage 25..100")
    p_av.add_argument("--seconds", type=float, default=20.0)
    p_av.set_defaults(func=cmd_demo_avoid)

    return ap


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
