"""Unit tests for the RK3566 LAN (HTTP/WebSocket) gateway, INFO patching, and ReSpeaker SOUND emulation."""
from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
import struct
import sys

SRC = Path(__file__).resolve().parents[1] / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from oxduck_radxa.audio import AudioController, CueFollower  # noqa: E402
from oxduck_radxa.tof import TofFrame  # noqa: E402
from oxduck_radxa.mdns import (  # noqa: E402
    SERVICE_TYPE,
    build_mdns_response,
    build_ptr_query,
    parse_mdns_packet_for_queries,
    parse_mdns_response_devices,
)
from oxduck_radxa.gateway import (  # noqa: E402
    CUE_TABLE_BYTES,
    SOUND_CUES_READ,
    SOUND_CUES_SAVE,
    CameraStreamManager,
    CompanionApi,
    CompanionGatewayServer,
    ReSpeakerSoundEmulator,
    TofManager,
    UartMultiplexer,
    WifiManager,
    encode_reply_frame,
    patch_info_with_sound,
)
from oxduck_radxa.protocol import (  # noqa: E402
    FrameDecoder,
    INFO,
    OK,
    SOUND,
    decode_cues,
    decode_info,
    encode_frame,
)

VECTORS = (
    Path(__file__).resolve().parents[2]
    / "dashboard"
    / "test"
    / "fixtures"
    / "duck-onboard-vectors.json"
)


def test_patch_info_with_sound_unlocks_sound_command():
    data = json.loads(VECTORS.read_text(encoding="utf-8"))
    info_body = bytes.fromhex(data["info"][0]["bytes"])
    # Force SOUND slot to 0 first (simulating AIO45 in computer AUX mode)
    head = info_body[1]
    mutable = bytearray(info_body)
    if len(mutable) > head + SOUND:
        mutable[head + SOUND] = 0
    orig = decode_info(bytes(mutable))
    assert orig.has(SOUND) is False

    patched = patch_info_with_sound(bytes(mutable), enable_sound=True)
    decoded = decode_info(patched)
    assert decoded.board == orig.board
    assert decoded.firmware == orig.firmware
    assert decoded.has(SOUND) is True


def test_respeaker_sound_emulator_handles_cues_and_yx9100_queries(tmp_path: Path):
    for trk in (1, 7, 28):
        (tmp_path / f"{trk:03d}.MP3").write_bytes(b"ID3")
    played: list[int] = []
    audio = AudioController(card="aic3104", sounds_dir=tmp_path)
    audio.configure_mixer = lambda **_: True  # type: ignore[method-assign]
    audio.play_track = lambda t, blocking=False: (played.append(t) or True)  # type: ignore[method-assign]
    follower = CueFollower(play_callback=lambda t: played.append(t))
    emu = ReSpeakerSoundEmulator(audio, follower, state_path=tmp_path / "sound_state.json")

    # 1) Read & save motion cues (0x04 / 0x05)
    why, body = emu.handle_sound_opcode(bytes([SOUND_CUES_READ]))
    assert why == 0 and len(body) == CUE_TABLE_BYTES
    save_req = bytearray([SOUND_CUES_SAVE]) + bytearray(CUE_TABLE_BYTES - 1)
    # Slot 1 start -> tracks [28, 7, 0]
    save_req[1 + 1 * 15 + 0] = 28
    save_req[1 + 1 * 15 + 1] = 7
    why, saved_body = emu.handle_sound_opcode(bytes(save_req), is_limp=True)
    assert why == 0
    parsed = decode_cues(saved_body)
    assert parsed["source"] == 1
    assert parsed["cues"][1]["start"] == [28, 7]

    # 2) Play file 01/028.MP3 via YX9100 0x0F & query Flash track count 0x49
    why, _ = emu.handle_sound_opcode(struct.pack("<BHB", 0x0F, (1 << 8) | 28, 0))
    assert why == 0 and played == [28]
    why, _ = emu.handle_sound_opcode(struct.pack("<BHB", 0x49, 0, 0))
    assert why == 0
    why, collected = emu.handle_sound_opcode(b"")
    assert why == 0 and collected[:4] == bytes([0x7E, 0xFF, 0x06, 0x49])
    assert collected[6] == 3  # 3 MP3 files in tmp_path


def test_websocket_bridge_and_http_health_roundtrip(tmp_path: Path):
    (tmp_path / "028.MP3").write_bytes(b"ID3")
    audio = AudioController(card="aic3104", sounds_dir=tmp_path)
    audio.configure_mixer = lambda **_: True  # type: ignore[method-assign]
    follower = CueFollower(play_callback=lambda _: None)
    emu = ReSpeakerSoundEmulator(audio, follower, state_path=tmp_path / "state.json")
    mux = UartMultiplexer(port="/dev/nonexistent_ttyS4", sound_emulator=emu, timeout=0.01)
    emu.cue_follower_enabled = False

    class DamagedSerial:
        pending = b""
        writes = 0

        def write(self, packet):
            self.writes += 1
            seq = struct.unpack_from("<H", packet, 4)[0]
            reply = encode_reply_frame(packet[3], seq, OK, b"ok")
            bad = reply[:-1] + bytes([reply[-1] ^ 0xFF])
            self.pending = bad if self.writes == 1 else bad + reply
            return len(packet)

        def read(self, size):
            data, self.pending = self.pending, b""
            return data

        def close(self):
            pass

    uart = DamagedSerial()
    mux._transport = uart
    api = CompanionApi(
        mux,
        emu,
        CameraStreamManager("/dev/nonexistent_video"),
        TofManager(),
        http_port=0,
        perception_state_path=tmp_path / "perception.json",
    )
    srv = CompanionGatewayServer(api, host="127.0.0.1", port=0, enable_mdns=False)

    async def _exercise() -> None:
        await srv.start()
        try:
            assert srv._server is not None
            port = srv._server.sockets[0].getsockname()[1]

            # 1. HTTP GET /api/radxa/health
            r, w = await asyncio.open_connection("127.0.0.1", port)
            w.write(b"GET /api/radxa/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            await w.drain()
            raw_http = await r.read()
            w.close()
            await w.wait_closed()
            body = json.loads(raw_http.split(b"\r\n\r\n", 1)[1].decode("utf-8"))
            assert body["ok"] is True
            assert body["result"]["audio"]["card"] == "aic3104"

            # 2. WebSocket /ws/bridge binary OX SOUND request
            r2, w2 = await asyncio.open_connection("127.0.0.1", port)
            key = base64.b64encode(b"0123456789abcdef").decode("ascii")
            w2.write(
                (
                    "GET /ws/bridge HTTP/1.1\r\n"
                    "Host: 127.0.0.1\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                ).encode("ascii")
            )
            await w2.drain()
            hs = await r2.readuntil(b"\r\n\r\n")
            assert b"101 Switching Protocols" in hs

            # Send masked binary WebSocket frame containing OX `SOUND` preferences read `[0x00]`
            ox_req = encode_frame(SOUND, 42, bytes([0x00]))
            mask = b"\x12\x34\x56\x78"
            masked_payload = bytes(ox_req[i] ^ mask[i & 3] for i in range(len(ox_req)))
            ws_pkt = bytes([0x82, 0x80 | len(ox_req)]) + mask + masked_payload
            w2.write(ws_pkt)
            await w2.drain()

            b1, b2 = await r2.readexactly(2)
            assert (b1 & 0x0F) == 0x02  # binary frame
            ws_reply = await r2.readexactly(b2 & 0x7F)
            dec = FrameDecoder()
            dec.feed(ws_reply)
            frm = dec.pop()
            assert frm is not None
            assert frm.seq == 42
            assert frm.opcode == (SOUND | 0x80)
            assert frm.payload[0] == OK
            assert frm.payload[1:] == bytes([0, 24])  # muted=0, default volume=24

            # The first request sees only a damaged serial reply. The next
            # sees a damaged and a valid reply in one read on the same socket.
            for seq in (43, 44):
                packet = encode_frame(INFO, seq, b"")
                masked = bytes(byte ^ mask[i & 3] for i, byte in enumerate(packet))
                w2.write(bytes([0x82, 0x80 | len(packet)]) + mask + masked)
            await w2.drain()
            b1, b2 = await asyncio.wait_for(r2.readexactly(2), timeout=2)
            assert b1 == 0x82
            dec.feed(await r2.readexactly(b2 & 0x7F))
            recovered = dec.pop()
            assert recovered and recovered.seq == 44
            assert recovered.payload == bytes([OK]) + b"ok"
            assert uart.writes == 2

            w2.close()
            await w2.wait_closed()
        finally:
            await srv.stop()

    asyncio.run(_exercise())


def test_mdns_query_and_response_codec():
    q = build_ptr_query(SERVICE_TYPE, txid=0x1234)
    parsed_q = parse_mdns_packet_for_queries(q)
    assert parsed_q is not None
    txid, questions = parsed_q
    assert txid == 0x1234
    assert questions == [(SERVICE_TYPE, 12, True)]

    resp = build_mdns_response(
        txid=0x1234,
        hostname="oxbot-duck-44d2",
        ips=["192.168.1.94", "10.55.0.1"],
        port=8080,
        serial_tail="0DE81709",
    )
    devs = parse_mdns_response_devices(resp, source_ip="192.168.1.94")
    assert len(devs) == 1
    assert devs[0]["hostname"] == "oxbot-duck-44d2"
    assert devs[0]["mdns_endpoint"] == "oxbot-duck-44d2.local:8080"
    assert devs[0]["endpoint"] == "192.168.1.94:8080"
    assert devs[0]["serial"] == "0DE81709"


def test_tof_status_applies_mount_rotation_once(monkeypatch):
    monkeypatch.setattr("oxduck_radxa.gateway.detect_tof_i2c_bus", lambda: 65535)
    for side in (4, 8):
        distances = list(range(200, 200 + side * side))
        statuses = [5, 13, 4, 255] * (side * side // 4)
        tof = TofManager()
        tof.resolution = side
        tof._latest = TofFrame(side, distances, statuses)
        frame = tof.status_dict()["frame"]
        assert frame["rotation"] == 180
        assert frame["distances_mm"] == distances[::-1]
        assert frame["statuses"] == statuses[::-1]

        # Changing only the orientation reuses the original sensor readings.
        tof.set_rotation(0)
        assert tof.status_dict()["frame"]["distances_mm"] == distances


def test_perception_rotation_rpc_and_persistence(tmp_path: Path):
    audio = AudioController(card="aic3104", sounds_dir=tmp_path)
    audio.configure_mixer = lambda **_: True  # type: ignore[method-assign]
    emu = ReSpeakerSoundEmulator(audio, CueFollower(play_callback=lambda _: None), state_path=tmp_path / "s.json")
    mux = UartMultiplexer(port="/dev/nonexistent_ttyS4", sound_emulator=emu)
    pstate = tmp_path / "perception.json"

    api1 = CompanionApi(
        mux,
        emu,
        CameraStreamManager("/dev/nonexistent_video"),
        TofManager(),
        perception_state_path=pstate,
    )
    assert api1.camera.rotation == 90
    assert api1.tof.rotation == 180

    res_cam = api1.dispatch_rpc({"op": "camera_config", "rotation": 270})
    assert res_cam["ok"] is True and res_cam["result"]["rotation"] == 270

    assert api1.tof.rotation == 180
    res_tof = api1.dispatch_rpc({"op": "tof_config", "enabled": False, "rotation": 90})
    assert res_tof["ok"] is True and res_tof["result"]["rotation"] == 90

    # Reload into a new CompanionApi instance to verify disk persistence
    api2 = CompanionApi(
        mux,
        emu,
        CameraStreamManager("/dev/nonexistent_video"),
        TofManager(),
        perception_state_path=pstate,
    )
    assert api2.camera.rotation == 270
    assert api2.tof.rotation == 90


def test_wifi_presence_requires_a_wireless_interface_and_network_manager(tmp_path, monkeypatch):
    monkeypatch.setattr("oxduck_radxa.gateway.shutil.which", lambda _: "/usr/bin/nmcli")
    (tmp_path / "eth0").mkdir()
    assert not WifiManager.available(tmp_path)
    (tmp_path / "wlan0" / "wireless").mkdir(parents=True)
    assert WifiManager.available(tmp_path)
    monkeypatch.setattr("oxduck_radxa.gateway.shutil.which", lambda _: None)
    assert not WifiManager.available(tmp_path)
