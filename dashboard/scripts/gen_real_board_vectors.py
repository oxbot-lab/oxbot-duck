"""真板子回复的对照数据：从板子上读到的原始字节（JSON，每项有 hex），交给 duck-onboard 的 Python 工具解码，
写成和 duck-onboard-vectors.json 一样的格式。参数：duck-onboard 的路径、读到的回复、输出文件。

读回复用的是配置器自己的代码（Node 里跑，node-usb/tty 代替浏览器的 WebUSB/Web Serial），见 test/fixtures/README.md。"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(sys.argv[1]).resolve() / 'tools'))
import onboard  # noqa: E402
from servo_bridge import BridgeClient  # noqa: E402


def via_client(method, data):
    client = BridgeClient.__new__(BridgeClient)
    client.request = lambda opcode, payload=b'': data
    return getattr(BridgeClient, method)(client)


def decode_info_json(data):
    """INFO：命令表的键写成字符串，和 JSON 一样。"""
    from dataclasses import asdict
    from servo_bridge import decode_info
    info = asdict(decode_info(data))
    info['commands'] = {str(number): version for number, version in info['commands'].items()}
    return info


DECODERS = {
    'status': onboard.decode,
    'debug': onboard.decode_debug,
    'info': decode_info_json,
    'rc': lambda d: via_client('rc', d),
    'calibration': lambda d: via_client('calibration', d),
    'model_info': onboard.decode_model_info,
    'switches': onboard.decode_switches,
    'servo_info': onboard.decode_servo_info,
    'calibrate': onboard.decode_calib,
}

replies = json.loads(Path(sys.argv[2]).read_text())
out = {kind: [] for kind in DECODERS}
for name, reply in replies.items():
    kind = name.rsplit('_', 1)[0] if name.rsplit('_', 1)[-1].isdigit() else name
    if kind in DECODERS:
        data = bytes.fromhex(reply['hex'])
        if kind == 'info' and len(data) >= 40:
            # Replace the board UID before publishing either the bytes or decoded fixture.
            data = data[:12] + bytes.fromhex('00112233445566778899aabb') + data[24:]
        decoded = DECODERS[kind](data)
        out[kind].append({'bytes': data.hex(), 'decoded': decoded})
Path(sys.argv[3]).write_text(json.dumps(out, ensure_ascii=False, indent=1) + '\n')
print({kind: len(v) for kind, v in out.items()})
