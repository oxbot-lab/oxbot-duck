"""CALIBRATE 回复的对照数据：随机字节交给 duck-onboard tools/onboard.py 的 decode_calib() 解码，
写成 JSON。参数：duck-onboard 的路径、输出文件。回复（版本号照 onboard.py）：开头 12 字节是采样的进度
（状态、失败的原因、采样的种类、过了多少 ms、一共多少 ms），后面 9 字节是标定的状态；读的时候再接 177 字节的标定
或者 260 字节的采样报告。没成的原因是全协议那张原因表里的编号（103–115），成功是 0。"""
import json
import random
import struct
import sys
from pathlib import Path

onboard_root = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(onboard_root / 'tools'))
import onboard  # noqa: E402

rng = random.Random(20261116)


def f32():
    return struct.unpack('<f', struct.pack('<f', rng.uniform(-3, 3)))[0]


def why():
    """采样的结果：成功（0），或者标定采样的十三个原因之一（CAPTURE_TORQUE 103 … CANCELLED 115）。"""
    return rng.choice((0, *range(103, 116)))


def header():
    h = bytearray(rng.randrange(256) for _ in range(21))
    state = rng.randrange(4)
    h[0], h[1], h[2], h[3] = onboard.CALIBRATE_VERSION, state, why() if state == 3 else 0, rng.randrange(4)
    return h


def block():
    b = bytearray(177)
    b[0] = rng.randrange(4)
    struct.pack_into('<2I', b, 1, rng.randrange(2 ** 32), rng.randrange(2 ** 32))
    for k in range(15):
        struct.pack_into('<BbHHH', b, 9 + 8 * k, rng.randrange(256), rng.choice((-1, 1)), rng.randrange(4096),
                         rng.randrange(4096), rng.randrange(4096))
    struct.pack_into('<12f', b, 129, *[f32() for _ in range(12)])
    return b


def report():
    b = bytearray(260)
    b[0], b[1], b[2] = rng.randrange(3), why(), rng.randrange(2)
    struct.pack_into('<H', b, 3, rng.randrange(0x8000))
    for k in range(15):
        struct.pack_into('<hHhhhB', b, 5 + 11 * k, rng.randrange(-32768, 32768), rng.randrange(65536),
                         rng.randrange(-32768, 32768), rng.randrange(-32768, 32768), rng.randrange(-32768, 32768),
                         rng.randrange(32))
    for offset in (170, 210):
        struct.pack_into('<HBB3f3f3f', b, offset, rng.randrange(1200), rng.randrange(3), why(),
                         *[f32() for _ in range(9)])
    b[250], b[251] = rng.randrange(3), why()
    struct.pack_into('<2f', b, 252, f32(), f32())
    return b


vectors = []
for data in (header(), header(), header() + block(), header() + block(), header() + report(), header() + report()):
    vectors.append({'bytes': bytes(data).hex(), 'decoded': onboard.decode_calib(bytes(data))})
Path(sys.argv[2]).write_text(json.dumps(vectors, ensure_ascii=False, allow_nan=False))
print(len(vectors), 'vectors')
