#!/usr/bin/env python3
"""Test vectors for a host program's decoders, from the Python tools: frames from
servo_bridge.encode_frame, STATUS through onboard.decode, DEBUG through onboard.decode_debug, RC through
BridgeClient, MODELS replies through onboard.decode_model_info, SWITCHES replies through
onboard.decode_switches, BUILD_INFO chunks through onboard.decode_build_info, DRIVE replies (a
STATUS each) through onboard.decode_drive, AUX_PORT replies through onboard.decode_aux_port, INFO replies through
servo_bridge.decode_info, BUS_DIAGNOSTICS through BridgeClient; and the numbers a host names: the commands, the states and the
stop reasons, as include/bridge.h and include/walker.h have them. Printed as JSON; oxduck_configurator keeps a copy as
test/fixtures/duck-onboard-vectors.json, so its decoders must agree with the ones status_check
checks against the firmware. (Written for this repository's web/ page, removed 2026-11-25.)
"""
import json
import random
import re
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import onboard  # noqa: E402
from dataclasses import asdict  # noqa: E402

from check_status import enum  # noqa: E402
from servo_bridge import (BOOTLOADER, BUS_TRACE, COMMANDS, DISARM, DRIVE, SOUND, STATUS, STATUS_NAMES, WHY,  # noqa: E402
                          BridgeClient, decode_info, encode_frame, status_of)

ROOT = Path(__file__).resolve().parents[1]

rng = random.Random(20261021)


def f32(low=-3.0, high=3.0):
    return struct.unpack('<f', struct.pack('<f', rng.uniform(low, high)))[0]


def random_values(fmt):
    values = []
    for count, code in re.findall(r'(\d*)([a-zA-Z])', fmt):
        if code == 'x':
            continue
        for _ in range(int(count or 1)):
            values.append({'B': lambda: rng.randrange(256), 'H': lambda: rng.randrange(65536),
                           'h': lambda: rng.randrange(-32768, 32768), 'I': lambda: rng.randrange(2 ** 32),
                           'f': f32}[code]())
    return values


def status_vector(*, rc_lost=False, level=False, bus_user=None, decode=onboard.decode):
    """STATUS, 102 bytes."""
    values = random_values(onboard.STATUS_FORMAT)
    values[0] = onboard.STATUS_VERSION
    values[3] = rng.randrange(64)  # the flags: bits 0..5
    values[4] = rng.randrange(6) if bus_user is None else bus_user  # who has the servo bus
    values[5] = rng.randrange(onboard.SLOTS)  # the acting slot
    values[13] &= 0x0F  # the slots' states: no sixteenth slot
    if rc_lost:
        values[30] = 0xFFFFFFFF  # rc_age_ms: after 14 bytes, 15 positions and now_ms
        values[-1] = 0xFFFF  # battery_mv: no reading
    data = bytearray(struct.pack(onboard.STATUS_FORMAT, *values))
    if level:
        data[76:88] = bytes(12)  # grav all zero: no tilt
    return {'bytes': data.hex(), 'decoded': decode(bytes(data))}


def debug_vector(*, rc_lost=False, level=False):
    """DEBUG, 480 bytes."""
    values = random_values(onboard.DEBUG_FORMAT)
    values[0] = onboard.DEBUG_VERSION
    values[3] = rng.randrange(64)  # the flags: STATUS's
    if rc_lost:
        values[9] = 0xFFFFFFFF  # rc_age_ms
    data = bytearray(struct.pack(onboard.DEBUG_FORMAT, *values))
    if level:
        data[76:88] = bytes(12)  # grav all zero: no tilt
    return {'bytes': data.hex(), 'decoded': onboard.decode_debug(bytes(data))}


def via_client(method, data):
    client = BridgeClient.__new__(BridgeClient)
    client.request = lambda opcode, payload=b'': data
    return getattr(BridgeClient, method)(client)


def rc_vector(full):
    """RC, 64 bytes: the fields packed, no reserved bytes."""
    if full:
        head = struct.pack('<BBIIIII', 1, 3, rng.randrange(300), rng.randrange(300), rng.randrange(10 ** 6),
                           rng.randrange(100), rng.randrange(100))
        link = bytes(rng.randrange(256) for _ in range(10))
        channels = [rng.randrange(0x800) for _ in range(16)]
        channels[:3] = [992, 993, 996]  # exact, rounded and half-way (1502.5) microseconds
    else:
        head = struct.pack('<BBIIIII', 1, 0, 0xFFFFFFFF, 0xFFFFFFFF, 0, rng.randrange(5), rng.randrange(5))
        link, channels = bytes(10), [0] * 16
    data = head + link + struct.pack('<16H', *channels)
    return {'bytes': data.hex(), 'decoded': via_client('rc', data)}


def bus_diagnostics_vector(fault, reading=True):
    """BUS_DIAGNOSTICS, 79 bytes, through BridgeClient.bus_diagnostics(): the registers, and at
    the end the battery at the latest servo I/O failure (none: all FF; a voltage 0xFFFF: no reading then)."""
    registers = [rng.randrange(2 ** 32) for _ in range(17)]
    registers[13] = rng.randrange(1, 1000)  # GPIO samples
    registers[12] = rng.randrange(registers[13] + 1)  # low samples, no more than those
    if fault:
        at_ms, mv, low_mv = rng.randrange(10 ** 7), rng.randrange(6000, 8500), rng.randrange(5000, 8500)
        if not reading:
            mv = low_mv = 0xFFFF
    else:
        at_ms, mv, low_mv = 0xFFFFFFFF, 0xFFFF, 0xFFFF
    data = struct.pack('<3B17II2H', 1, rng.randrange(12), rng.randrange(2), *registers, at_ms, mv, low_mv)
    return {'bytes': data.hex(), 'decoded': via_client('bus_diagnostics', data)}


def joint_table_vector():
    """The joint table in use (CALIBRATE's read 0; the command that sent only the table is
    gone), CALIBRATE: the 21-byte head and the 177-byte set, through
    BridgeClient.calibration(). One joint is all zero, as when the table in use does not have it."""
    head = bytearray(21)
    head[0] = onboard.CALIBRATE_VERSION
    block = bytearray(177)
    block[0] = 3
    struct.pack_into('<2I', block, 1, 20261124, rng.randrange(2 ** 32))
    ids = [20, 21, 22, 23, 24, 10, 11, 12, 13, 14, 30, 31, 32, 33, 34]
    for k, servo_id in enumerate(ids):
        if k == 12:
            continue  # all zero
        low = rng.randrange(0, 2000)
        zero = rng.randrange(low, 2500)
        struct.pack_into('<BbHHH', block, 9 + 8 * k, servo_id, rng.choice((-1, 1)), zero, low, rng.randrange(zero, 4096))
    struct.pack_into('<9f', block, 129, 1, 0, 0, 0, 1, 0, 0, 0, 1)
    data = bytes(head + block)
    decoded = via_client('calibration', data)
    decoded['joints'] = {str(i): j for i, j in decoded['joints'].items()}
    return {'bytes': data.hex(), 'decoded': decoded}


def model_info_vector(name, progress):
    """MODELS' reply, 130 bytes: the progress head (the
    erase; why a reason of servo_bridge.WHY when it failed: the flash's), the upload, the slot, its model,
    the store, the model's parameters."""
    def u32():
        return rng.randrange(2 ** 32)
    why = 102 if progress == 3 else 0
    values = [1, progress, why, rng.randrange(5), u32(), u32(), u32(), rng.choice((0, u32())),
              rng.randrange(32), rng.randrange(5), rng.randrange(4), rng.randrange(3), rng.randrange(65536), u32(), u32(), u32(),
              name.encode().ljust(32, b'\0'), f32(), u32(), u32(), u32(), u32(), u32(),
              0xEF, 0x40, 0x17, rng.randrange(4), rng.randrange(15), u32(), u32(), u32(),
              rng.randrange(2), rng.randrange(16), rng.randrange(90)] + [rng.randrange(65536) for _ in range(4)] + [f32(), f32()]
    data = struct.pack(onboard.MODEL_INFO_FORMAT, *values)
    return {'bytes': data.hex(), 'decoded': onboard.decode_model_info(data)}


def switches_vector():
    """SWITCHES: each slot's model's channel."""
    values = random_values(onboard.SWITCHES_FORMAT)
    values[0] = 1  # the version
    values[1] = rng.randrange(4)  # where they came from
    data = struct.pack(onboard.SWITCHES_FORMAT, *values)
    return {'bytes': data.hex(), 'decoded': onboard.decode_switches(data)}


def aux_port_vector(role, baud, saved_role, saved_baud, source,
                    bauds=(115200, 230400, 460800, 921600, 1000000, 1500000)):
    """AUX_PORT: 13 bytes, then the baud rates."""
    data = struct.pack(onboard.AUX_PORT_FORMAT, 1, role, saved_role, source, baud, saved_baud,
                       len(bauds)) + struct.pack(f'<{len(bauds)}I', *bauds)
    return {'bytes': data.hex(), 'decoded': onboard.decode_aux_port(data)}


def build_info_vector(total, offset, length):
    text = bytes(rng.randrange(32, 127) for _ in range(length))
    data = struct.pack('<BHH', 1, total, offset) + text
    got = onboard.decode_build_info(data)
    return {'bytes': data.hex(), 'decoded': {'total': got['total'], 'offset': got['offset'], 'text': got['text'].hex()}}


def info_vector(version, flags, commit, board, table, *, reset_flags=0x14, head_extra=0):
    """INFO: 40 bytes of head, then the command table.
    head_extra: a later firmware's longer head, which a host must step over to find the table."""
    serial = bytes(rng.randrange(256) for _ in range(12))
    head = struct.pack("<4B3BB4s12s16s", 1, 40 + head_extra, len(table), reset_flags,
                       *version, flags, bytes.fromhex(commit), serial, board.encode())
    data = head + bytes(rng.randrange(256) for _ in range(head_extra)) + bytes(table)
    decoded = asdict(decode_info(data))
    decoded['commands'] = {str(number): v for number, v in decoded['commands'].items()}
    return {'bytes': data.hex(), 'decoded': decoded}


# What the firmware's table holds, the audio board on the GPS connector: every number from 1 to 21,
# each command's version (include/bridge.h BRIDGE_*_VERSION).
VERSIONS = {name: 1 for name in COMMANDS}  # every command is version 1 in firmware 1.0.0
INFO_TABLE = [0] + [VERSIONS[name] for name in COMMANDS]


def walker_enum(typename, prefix):
    numbers = enum((ROOT / 'include' / 'walker.h').read_text(), typename, prefix)
    return dict(sorted(numbers.items(), key=lambda item: item[1]))


def cues_vector(source, density):
    """SOUND 04/05's reply: where the table came from, then 5 moments of each of the 15 slots,
    each up to 3 calls by track and 0 after them; the walk slot's all 0. density: how many moments sound."""
    calls = sound_calls()
    table = [0] * 15
    for _ in range(5 * 14):
        picked = rng.sample(calls, rng.randint(1, 3)) if rng.random() < density else []
        table += picked + [0] * (3 - len(picked))
    data = bytes([source] + table)
    return {'bytes': data.hex(), 'decoded': onboard.decode_cues(data)}


def sound_calls():
    """factory_audio_ids.h's sound_call_bits (tools/factory_audio.py): the tracks an action's moment may play."""
    text = (ROOT / 'include' / 'factory_audio_ids.h').read_text()
    tracks = int(re.search(r'#define SOUND_TRACKS (\d+)u', text)[1])
    bits = [int(b, 16) for b in re.search(r'sound_call_bits\[[^]]*\] = \{([^}]*)\}', text)[1].split(',')]
    return [t for t in range(1, tracks + 1) if bits[t // 8] >> t % 8 & 1]


def failure_vector(why, tail=b''):
    """A failure's payload: its kind, the reason, and after an EXCHANGE what the servos sent."""
    payload = bytes([status_of(why), why]) + tail
    return {'bytes': payload.hex(), 'decoded': {'status': status_of(why), 'why': why, 'data': tail.hex()}}


def main():
    frames = []
    for opcode, length in ((STATUS, 0), (BOOTLOADER, 4), (0x80 | STATUS, 509), (0x80 | DISARM, 2), (BUS_TRACE, 512)):
        seq = rng.randrange(65536)
        payload = bytes(rng.randrange(256) for _ in range(length))
        frames.append({'opcode': opcode, 'seq': seq, 'payload': payload.hex(), 'frame': encode_frame(opcode, seq, payload).hex()})
    vectors = {
        'frames': frames,
        'rc': [rc_vector(True), rc_vector(False)],
        'joint_table': [joint_table_vector()],
        # MODELS: no erase yet, erasing, erased, an erase that failed, and one more
        'model_info': [model_info_vector('pick int8-g32', 0), model_info_vector('前滚翻 新版', 1), model_info_vector('', 2),
                       model_info_vector('expressive excited_ox_2250', 3), model_info_vector('getup getup_ox1120_4500', 2)],
        'switches': [switches_vector() for _ in range(4)],
        'build_info': [build_info_vector(1051, 0, 480), build_info_vector(1051, 960, 91), build_info_vector(751, 751, 0)],
        # last, so the vectors before it stay as they were (one random stream)
        # DRIVE: a STATUS, one for each of the six who-has-the-bus values
        'drive': [status_vector(bus_user=n, decode=onboard.decode_drive) for n in range(6)],
        # AUX_PORT: a new duck; a computer saved for the next start; a computer in use; unused;
        # a damaged setting; a firmware offering other rates
        'aux_port': [aux_port_vector(2, 0, 2, 0, 0), aux_port_vector(2, 0, 3, 115200, 0),
                     aux_port_vector(3, 1500000, 3, 1500000, 1), aux_port_vector(1, 0, 1, 0, 1),
                     aux_port_vector(2, 0, 2, 0, 2), aux_port_vector(3, 2000000, 2, 0, 1, bauds=(57600, 2000000))],
        # INFO: a development build; a release with the GPS connector on a computer (no SOUND)
        # and this port holding the lease; an image built outside git; a later firmware with a longer
        # head, a command 22 and a DRIVE that has learnt more
        'info': [info_vector((0, 1, 0), 3, 'bb0d6f16', 'flow-aio45', INFO_TABLE),
                 info_vector((1, 0, 0), 0, '0a1b2c3d', 'flow-aio45', [0 if n == SOUND else v for n, v in enumerate(INFO_TABLE)],
                             reset_flags=0x24),
                 info_vector((2, 13, 255), 0, '00000000', 'another-board15', INFO_TABLE, reset_flags=0x0c),
                 info_vector((1, 4, 2), 0, 'fedcba98', 'flow-aio45',
                             [2 if n == DRIVE else v for n, v in enumerate(INFO_TABLE)] + [1], head_extra=8, reset_flags=0)],
        # STATUS and DEBUG: one of each, and one with no
        # remote and no tilt
        'status': [status_vector(), status_vector(rc_lost=True, level=True)],
        'debug': [debug_vector(), debug_vector(rc_lost=True, level=True)],
        # the kinds, every reason there is with the kind its number belongs to, and a few
        # failures as they come: two bytes, and after an EXCHANGE what the servos had sent
        'kinds': [{'status': number, 'name': name} for number, name in STATUS_NAMES.items()],
        'reasons': [{'why': number, 'name': name, 'status': status_of(number)} for number, (name, _) in WHY.items()],
        'failures': [failure_vector(64), failure_vector(16), failure_vector(35), failure_vector(102),
                     failure_vector(98), failure_vector(100, bytes.fromhex('ffff0a')), failure_vector(200)],
        # every command's number, every state and every stop reason, by the firmware's names
        # (status_check checks the tools' tables against these headers)
        'commands': [{'opcode': number, 'name': name} for name, number in COMMANDS.items()],
        'states': [{'state': number, 'name': name} for name, number in walker_enum('walker_state_t', 'WALKER_').items()],
        'stops': [{'stop': number, 'name': name} for name, number in walker_enum('walker_stop_t', 'WALKER_STOP_').items()],
        # what each action sounds like: the moments (actions.h) and the tracks a moment
        # may play (factory_audio_ids.h), by the firmware's numbers; SOUND 04's reply: nothing saved, saved,
        # damaged
        'cueMoments': [{'moment': number, 'name': name} for name, number in
                       sorted(enum((ROOT / 'include' / 'actions.h').read_text(), 'motion_cue_moment_t',
                                   'MOTION_CUE_').items(), key=lambda item: item[1])],
        'soundCalls': sound_calls(),
        'cues': [cues_vector(0, 0.1), cues_vector(1, 0.5), cues_vector(2, 0.0), cues_vector(1, 1.0)],
        # BUS_DIAGNOSTICS: a servo I/O failure with the battery then, none this boot, one without a reading
        'bus_diagnostics': [bus_diagnostics_vector(True), bus_diagnostics_vector(False), bus_diagnostics_vector(True, False)],
    }
    json.dump(vectors, sys.stdout, allow_nan=False)


if __name__ == '__main__':
    main()
