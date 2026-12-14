#!/usr/bin/env python3
"""USB/UART tool for the Oxbot Duck firmware (run with pyserial; numpy and onnxruntime for verify).

  onboard.py status              one snapshot: state, who drives, self-test, timing, remote, attitude (STATUS and DEBUG)
  onboard.py info                who the board is and what it can do (INFO): firmware version
                                 and commit, the board, its serial number, and every command it has
  onboard.py monitor [--log F]   poll DEBUG ~25 times a second, print once a second, log every new cycle (JSONL)
  onboard.py verify [--seconds N] while walking, rerun the board's observations on onnxruntime
                                 and compare with the actions the board computed
  onboard.py stop                DISARM: the duck goes limp at once (emergency stop)
  onboard.py dfu                 restart into the ROM DFU loader (refused while torque is on; the image is then written over USB)
  onboard.py model show [--slot N]    what the external flash's slots hold (the ones with a model
                                 without --slot): the file, how the walker runs it, whether it is
                                 ready, its self-test and how often it was used
  onboard.py model upload FILE [--slot N]  limp: write a model file (cmake --build --preset host --target models)
                                 into a slot; slot 0 takes the walk model, 1-14 the actions;
                                 without --slot the walk model goes to 0, an action to the first empty one
  onboard.py model clear --slot N   limp: empty a slot
  onboard.py switches            the switch channel of each slot's action (SWITCHES)
  onboard.py switches set SLOT=CH ...   limp: change and save them, e.g. 1=7 6=11; CH 0 takes the switch away
  onboard.py servos              limp: read every servo once (position, speed, load, voltage,
                                 temperature, status, current); refused while torque is on
  onboard.py build               where the firmware came from (BUILD_INFO): git commit, uncommitted
                                 changes, every build option, network and calibration files
  onboard.py rx-bind [--timeout S]   limp: put the onboard ELRS receiver into binding mode (RX_BIND),
                                 then watch the radio link drop and come back once the transmitter
                                 binds; refused while torque is on
  onboard.py calib show [--default | --preview]   walk-all firmware: the calibration in use (or the
                                 compiled one, or the preview), where each part comes from
  onboard.py calib joint-zero [--joints all|legs|head|10,11,..] [--pose model-zero|straight-legs]
                                 limp: hold the duck in the pose, the board reads the joints for 1 s
                                 and previews new zeros and windows (nothing saved)
  onboard.py calib imu-level / imu-nose   limp: hold the duck level, then nose down 10-50 deg, still
                                 for 10 s each; after both the board previews the IMU mounting
  onboard.py calib set-joint --joint ID --zero Z   limp: preview one joint's zero given outright (raw
                                 counts); its window is always the firmware's, moved with the zero
  onboard.py calib save [--joints] [--imu]   limp: save the preview (all of it if none is
                                 named); in use at once
  onboard.py calib reset [--joints] [--imu]  limp: back to the compiled calibration (all
                                 of it if none is named)
  onboard.py calib cancel        stop a capture
  onboard.py aux                 what the GPS connector (UART7) is for: the audio board, a computer
                                 (Radxa, Raspberry Pi, ...) speaking this protocol, or nothing
  onboard.py aux set audio | unused | computer [BAUD]   limp: change and save it; in use after the
                                 next start. BAUD is 115200, 230400, 460800, 921600, 1000000 or
                                 1500000 (the default, the Radxa's)
  onboard.py sound play N [--volume V]   play track N on the audio board (the GPS connector set to
                                 it: onboard.py aux), or a name from sounds/tracks.json (mock, greet_c);
                                 a kind (greet, no, wheee) picks one of its variants at random
  onboard.py sound list          the tracks on the board (sounds/tracks.json), no board needed
  onboard.py sound cues          what each action sounds like: for each slot, up to three calls of the
                                 factory bank at each moment of its action, played in turn
  onboard.py sound cues set 1.start=inquire_d,inquire_i,greet_f 2.start=roll 4.hold=none ...   limp:
                                 change and save some of them; moments start, mouth, done, hold, release;
                                 up to three calls by name (sound list) or number, one of the preset mixes
                                 (pickStart, roll, expressive, ...: its three calls) or none
  onboard.py sound volume V / stop / query   set the volume (0..30), stop, or print what the board
                                 answers to its status, volume and file-count queries
  onboard.py sound ... --pin r7  send on R7 instead (TX and RX swapped, for a crossed cable);
                                 --no-check leaves out the check bytes, --ack asks for an acknowledgement

The port defaults to the USB device named "Oxbot Duck". On a
computer wired to the GPS connector, use its serial port at the baud rate set with aux, e.g. on the
Radxa: --port /dev/ttyS4 --baud 1500000. Every port may ask the same; firmware before that
answers only reads, stop and the remote there.
"""
import argparse
import json
import math
import random
import struct
import sys
import time
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from servo_bridge import (AUX_PORT, BOOTLOADER, BUILD_INFO, CALIBRATE, CALIBRATE_VERSION, COMMAND_NAMES, DEBUG, DRIVE,  # noqa: E402
                          MODELS, NO_COMMAND, PROGRESS_DONE, PROGRESS_FAILED, PROGRESS_RUNNING, PROGRESS_STATES, RC,
                          RX_BIND, SERVO_INFO, SOUND, STATUS, SWITCHES, BridgeClient, BridgeStatusError, ProtocolError,
                          ResponseTimeout, decode_progress, open_serial, reset_cause, wait_done, why_text)

# AUX_PORT: what the GPS connector's UART7 is for. 14 bytes, then the
# baud rates a computer may use.
AUX_PORT_FORMAT = '<4B2IB'
assert struct.calcsize(AUX_PORT_FORMAT) == 13
AUX_ROLES = {1: 'unused', 2: 'audio', 3: 'computer'}
AUX_ROLE_NAMES = {'unused': '不用', 'audio': '语音板（YX9100）', 'computer': '电脑（Radxa、树莓派等，走上位机协议）'}
# Where a setting in use came from: SWITCHES and AUX_PORT, one table.
SETTING_SOURCES = {0: '默认（没有保存过）', 1: '保存的设置', 2: '保存的设置损坏或者不合理，用默认', 3: '外部 Flash 读不了，用默认'}
# The same numbers for the action settings (SWITCHES, SOUND 04): there are no defaults, nothing saved is no settings.
ACTION_SOURCES = {0: '没有保存过', 1: '保存的设置', 2: '保存的设置损坏，当作没有保存过', 3: '外部 Flash 读不了，没有设置'}
AUX_DEFAULT_BAUD = 1500000
# The audio board's commands (DFPlayer command set) and queries, docs/protocol.md SOUND.
AUDIO_PLAY, AUDIO_VOLUME, AUDIO_STOP = 0x03, 0x06, 0x16
TRACKS_FILE = Path(__file__).resolve().parent.parent / 'sounds' / 'tracks.json'
AUDIO_QUERIES = {0x3F: '在线的存储设备', 0x42: '播放状态', 0x43: '音量', 0x47: 'U 盘文件数', 0x48: 'TF 卡文件数',
                 0x49: 'Flash 文件数'}
# STATUS: what the duck is doing now, 102 bytes; DRIVE answers with it too. The acting
# slot, the fifteen slots' states half a byte each, the battery's voltage at the end. Every
# command is version 1 in firmware 1.0.0.
STATUS_VERSION, DEBUG_VERSION = 1, 1
STATUS_BYTES = 102
SLOTS = 15  # WALKER_SLOTS: slot 0 the walk model, 1-14 the actions
STATUS_FORMAT = '<14B15h4I3ff3f3fH'
DEBUG_FORMAT = '<4B8If4I2H3ff3f3f15h15h3h3h15H2B55f14f'
assert struct.calcsize(STATUS_FORMAT) == STATUS_BYTES and struct.calcsize(DEBUG_FORMAT) == 480
# STATUS byte 4: who has the servo bus, as the port that asked sees it.
BUS_USERS = {0: '没有（松力）', 1: '遥控器在控制', 2: '这个连接在当遥控器（DRIVE）', 3: '另一个连接在当遥控器（DRIVE）',
             4: '这个连接直接控制着舵机（ARM）', 5: '另一个连接直接控制着舵机（ARM）'}
# A slot's model state (STATUS bytes 6..13, half a byte each).
MODEL_STATUS = {0: '空的', 1: '就绪', 2: 'SRAM 不够（EOPB0 不是第 0 档）', 3: '自检失败',
                4: '模型文件损坏，或者这个位置不收这种模型（位置 0 只收走路模型）', 5: '外部 Flash 读不了'}
EOPB0_RESULT = {0: '档位正确', 1: '其他选项字节不是默认值，拒绝修改', 2: '改过一次仍不对，不再重试', 3: '写入出错'}
# STATUS byte 1 and 2 (include/walker.h walker_state_t, walker_stop_t; numbers have no
# gaps). status_check checks both tables against walker.h.
STATES = {0: '开机，等 CH5（或网页的站起）先关一次', 1: '松力待命', 2: '正在站起', 3: '走路中',
          4: '已停止，等 CH5（或网页的站起）关一次', 5: '做动作中',
          6: '摔倒了，上着力摆站姿，1 秒后做摔倒后的动作',
          7: '起身卡住，已松力，等待一次重试'}
STOPS = {0: '', 1: '站起过程中 CH5 拨关', 2: 'CH5 拨关', 3: '遥控信号断开超过 1 秒', 4: '倾斜超过 25°',
         5: '舵机或 IMU 超过 150 ms 没有数据', 6: '有关节停在校准范围外很远，先用手扳回来', 7: '上力时舵机总线出错',
         8: '上位机发来 DISARM（USB、蓝牙或 GPS 插座上的电脑）', 9: '拨 CH5 时摇杆没回中', 10: '关节标定没载入，或者没有能用的走路模型，拒绝上力', 11: '有程序经 USB、蓝牙或 GPS 插座占着舵机总线',
         12: '观测或动作出现 NaN/Inf', 13: '动作做完还没站起来（倾斜超过 25°），又没有摔倒后的动作',
         14: '网页在控制，超过 1 秒没收到 DRIVE', 15: '网页在控制，发来站起关（DRIVE）',
         16: '髋俯仰在范围外，舵机断过电（读数可能差一圈），先用手扳回来', 17: '髋俯仰没能带回范围里（不动或太慢）',
         18: '舵机欠压保护，已松力', 19: '起身卡住，已松力'}
WEIGHTS = {0: 'fp16', 1: 'int8 每行一个系数', 2: 'int8 每 32 个一个系数'}
# MODELS reply, 130 bytes: the progress head (the last BEGIN's
# erase), the upload, the slot asked about (byte 22 its model's command), its model (the slot's counters;
# zero past the walker's slots), the store, and the model's parameters.
MODEL_INFO_FORMAT = '<4B2I' + '2I' + '4BH3I32s' + 'f5I' + '5B3I' + '3B4H2f'
assert struct.calcsize(MODEL_INFO_FORMAT) == 130
MODELS_READ, MODELS_BEGIN, MODELS_WRITE, MODELS_COMMIT, MODELS_CLEAR = range(5)
MODEL_FORMAT_VERSION = 5  # include/model_store.h; 4: byte 91 zero; 5: no centred flag
MODEL_HEADER_BYTES, MODEL_PAGE, WALK_SLOT = 128, 256, 0
SLOT_STATES = {0: '空的', 1: '有模型', 2: '文件头损坏', 3: '正忙，暂时读不了', 4: '读不了'}
# How the walker runs a model (include/walker.h walker_params_t).
COMMANDS = {0: '摇杆（走路模型）', 1: '全零', 2: '相位', 3: '按住开关时是 1'}
TRIGGERS = {0: '手动（开关或网页，摇杆先回中）', 1: '摔倒以后'}
# What each action sounds like (SOUND 04/05): for each slot, five moments, each up to
# CUE_TRACKS calls of the factory sound bank by track number (sounds/factory-v1.json), the calls first and 0
# after them, played in turn.
CUE_MOMENTS = ('start', 'mouth', 'done', 'hold', 'release')  # motion_cue_moment_t
CUE_TRACKS = 3
CUE_MOMENT_NAMES = {'start': '开始', 'mouth': '嘴闭上', 'done': '做完', 'hold': '按住开关', 'release': '松开开关'}
FACTORY_BANK = json.loads((Path(__file__).resolve().parent.parent / 'sounds' / 'factory-v1.json').read_text())
SOUND_KINDS = FACTORY_BANK['kinds']
SOUND_CALLS = {t['name']: t['track'] for t in FACTORY_BANK['tracks'] if t['category'] != 'alert'}
# Preset mixes (sounds/factory-v1.json "mixes"): three calls of different moods, what the model library gives the actions of 2026-11
SOUND_MIXES = {mix['name']: mix['tracks'] for mix in FACTORY_BANK['mixes']}
SOUND_KIND_NAMES = {'greet': '打招呼', 'inquire': '疑问', 'curious': '好奇', 'mmh': '嗯？', 'yes': '肯定', 'yes_fast': '快速肯定',
                    'no': '否定', 'peck': '啄食', 'chirp': '小声啾', 'wheee': '兴奋长叫', 'coo': '低吟', 'alarm': '受惊',
                    'angry': '生气', 'defiant': '不服', 'devastated': '沮丧', 'excited': '兴奋', 'impatient': '不耐烦',
                    'laugh': '大笑', 'mock': '嘲讽', 'play_dead': '装死', 'sad': '难过'}
assert sorted(SOUND_KIND_NAMES) == sorted(SOUND_KINDS)
SOUND_CUES_READ, SOUND_CUES_SAVE = 4, 5
# SWITCHES: where the action settings came from, each slot's
# model's channel (CH numbers, 0 without a switch), the channels allowed.
SWITCHES_FORMAT = f'<2B{SLOTS}BH'
assert struct.calcsize(SWITCHES_FORMAT) == 19
HOLDS ={0: '不在', 1: '正在从外部 Flash 读回', 2: '读回了，正在校验', 3: '在'}
FLASH_CHIPS = {(0xEF, 0x40): 'Winbond W25Q', (0xEF, 0x70): 'Winbond W25Q（-IM/-JM）'}
BEAT_MS = 20.0
EOPB0 = {0: (512, 128), 1: (448, 192), 2: (384, 256), 3: (320, 320), 4: (256, 384), 5: (192, 448), 6: (128, 512)}
DEFAULT_MODEL = Path(__file__).resolve().parents[1] / 'policies/walk_ox1120_8000.onnx'  # the walk network (CMakeLists.txt MODEL), slot 0


def is_duck_product(product):
    """The duck's USB product string, "Oxbot Duck"."""
    product = product or ''
    return product == 'Oxbot Duck'


def find_port():
    from serial.tools import list_ports
    ports = [p for p in list_ports.comports() if is_duck_product(p.product)]
    if len(ports) != 1:
        raise SystemExit(f'found {len(ports)} duck USB ports ("Oxbot Duck"); pass --port')
    return ports[0].device


def flag_fields(flags):
    """STATUS and DEBUG byte 3 (include/status.h STATUS_*); bits 6 and 7 are zero."""
    return dict(ready=bool(flags & 1), rc_valid=bool(flags & 2), switch_on=bool(flags & 4), imu_valid=bool(flags & 8),
                stored_calibration=bool(flags & 16), calibration_problem=bool(flags & 32))


def tilt_of(grav):
    return math.degrees(math.acos(max(-1.0, min(1.0, -grav[2])))) if any(grav) else None


def decode(data):
    """STATUS: what the duck is doing now. DRIVE's reply is one, too."""
    if len(data) < STATUS_BYTES or data[0] < STATUS_VERSION:
        raise ProtocolError('unsupported STATUS version or length')
    it = iter(struct.unpack(STATUS_FORMAT, data[:STATUS_BYTES]))
    take = lambda n=1: next(it) if n == 1 else [next(it) for _ in range(n)]  # noqa: E731
    version, state, stop, flags, bus_user, action_slot = take(6)
    s = dict(version=version, state=state, last_stop=stop, **flag_fields(flags), bus_user=bus_user,
             action_slot=action_slot)
    # each slot's model state, half a byte each, slot 2k in the low half
    s['model_status'] = [b >> shift & 0x0F for b in take(8) for shift in (0, 4)][:SLOTS]
    s['position'] = take(15)
    s['now_ms'], s['rc_age_ms'], s['lost_replies'], s['write_errors'] = take(4)
    s['cmd'], s['mouth_deg'], s['grav'], s['gyro_rad'] = take(3), take(), take(3), take(3)
    s['battery_mv'] = take()  # what the undervoltage protection goes by; 0xFFFF no reading
    if s['rc_age_ms'] == 0xFFFFFFFF:
        s['rc_age_ms'] = None
    if s['battery_mv'] == 0xFFFF:
        s['battery_mv'] = None
    s['tilt_deg'] = tilt_of(s['grav'])
    return s


def decode_debug(data):
    """DEBUG (STATUS's flags, states and stop reasons; the skills' counters are MODELS'):
    one whole control cycle and the boot self-test. Its layout follows the
    walking network (55 of its 61 observations are sent, the rest are always zero)."""
    if len(data) < 480 or data[0] != DEBUG_VERSION:
        raise ProtocolError('unsupported DEBUG version or length')
    it = iter(struct.unpack(DEBUG_FORMAT, data[:480]))
    take = lambda n=1: next(it) if n == 1 else [next(it) for _ in range(n)]  # noqa: E731
    version, state, stop, flags = take(4)
    d = dict(version=version, state=state, last_stop=stop, **flag_fields(flags))
    (d['now_ms'], d['steps'], d['policy_steps'], d['lost_replies'], d['write_errors'], d['rc_age_ms'],
     d['policy_cycles'], d['policy_cycles_max']) = take(8)
    d['selftest_error'] = take()
    d['selftest_cycles'], model, imu, d['joint_calibration_date'] = take(4)
    d['model_sha'], d['imu_sha'] = f'{model:08x}', f'{imu:08x}'
    d['eopb0'], d['cpu_mhz'] = take(2)
    d['cmd'], d['mouth_deg'], d['grav'], d['gyro_rad'] = take(3), take(), take(3), take(3)
    d['position'], d['speed'], d['accel_raw'], d['gyro_raw'], d['goals'] = take(15), take(15), take(3), take(3), take(15)
    d['weights'], d['eopb0_result'] = take(2)
    d['obs'], d['action'] = take(55) + [0.0] * 6, take(14)
    if d['rc_age_ms'] == 0xFFFFFFFF:
        d['rc_age_ms'] = None
    d['tilt_deg'] = tilt_of(d['grav'])
    return d


def read_debug(client):
    return decode_debug(client.request(DEBUG))


def connect(args):
    return BridgeClient(open_serial(args.port or find_port(), args.baud), response_timeout=0.3)


def summary(s, d):
    """STATUS (s) and DEBUG (d) in words."""
    us = lambda cycles: cycles / d['cpu_mhz'] / 1000  # noqa: E731
    sram, zw = EOPB0.get(d['eopb0'] & 0xFF, (None, None))
    return '\n'.join([
        f"状态：{state_text(s)}" + (f"（上次停止：{STOPS.get(s['last_stop'])}）" if s['last_stop'] else ''),
        f"谁在用舵机：{BUS_USERS.get(s['bus_user'], s['bus_user'])}",
        f"自检：{'通过' if s['ready'] else '未通过'}，误差 {d['selftest_error']:.1e} rad，"
        f"开机时每次推理 {us(d['selftest_cycles']):.2f} ms；走路中最近 {us(d['policy_cycles']):.2f} ms，最长 {us(d['policy_cycles_max']):.2f} ms",
        f"芯片：{d['cpu_mhz']} MHz，EOPB0 0x{d['eopb0']:04x}" + (f"（SRAM {sram} KB，零等待闪存 {zw} KB）" if sram else '')
        + f"；EOPB0 检查：{EOPB0_RESULT.get(d['eopb0_result'], d['eopb0_result'])}",
        f"模型 {d['model_sha']}（权重 {WEIGHTS.get(d['weights'], d['weights'])}），IMU 校准 {d['imu_sha']}，"
        f"关节校准 {d['joint_calibration_date']}"
        + ('（有板上存储的标定在用，calib show 看详情）' if s['stored_calibration'] else '')
        + ('；板上存储的标定有问题，至少一部分用编译期默认（calib show）' if s['calibration_problem'] else ''),
        f"电池：{battery_text(s)}（欠压保护 6.6 V；换算没拿万用表核过）",
        f"遥控：{remote_text(s)}",
        f"指令 vx {s['cmd'][0]:+.2f} vy {s['cmd'][1]:+.2f} wz {s['cmd'][2]:+.2f}，嘴 {s['mouth_deg']:.0f}°"
        + (f"，倾角 {s['tilt_deg']:.1f}°" if s['tilt_deg'] is not None else ''),
        f"计数：{d['steps']} 步，推理 {d['policy_steps']} 次，舵机丢包 {s['lost_replies']}，写失败 {s['write_errors']}",
        f"模型：{models_text(s)}（参数、自检误差、用了几次：model show）",
    ])


def remote_text(s):
    """STATUS's radio: there now (heard within 1 s), heard once and gone, or never heard."""
    if s['rc_valid']:
        return f"有信号，{s['rc_age_ms']} ms 前，CH5 {'开' if s['switch_on'] else '关'}"
    return '没有信号' + (f"（最后收到是 {s['rc_age_ms']} ms 前）" if s['rc_age_ms'] is not None else '')


def battery_text(s):
    """STATUS's battery voltage: the one the undervoltage protection goes by."""
    return '读不到' if s['battery_mv'] is None else f"{s['battery_mv'] / 1000:.2f} V"


def state_text(s):
    """STATUS's state, with the slot of the action it runs."""
    text = STATES.get(s['state'], s['state'])
    return f"{text}（位置 {s['action_slot']}）" if s['state'] in (5, 6) else text


def models_text(s):
    """The slots' model states in a line: the walk model's, then each action slot that is not empty."""
    walk = s['model_status'][WALK_SLOT]
    parts = [f"走路：{MODEL_STATUS.get(walk, walk)}" + ('，站不起来' if walk != 1 else '')]
    parts += [f"位置 {n}：{MODEL_STATUS.get(v, v)}" for n, v in enumerate(s['model_status']) if n != WALK_SLOT and v != 0]
    return '；'.join(parts) + ('' if len(parts) > 1 else '；没有动作模型')


def read_summary(client):
    """Both replies, in words (status, and flash.py once the new image is up)."""
    return summary(decode(client.request(STATUS)), read_debug(client))


def cmd_status(args):
    with connect(args) as client:
        print(read_summary(client))
        print(boot_line(client))


def info_summary(i):
    """INFO in words: the image, the board, and the command table."""
    commit = f"提交 {i.commit}" if i.commit else '不是从 git 编的'
    notes = [commit] + (['开发版'] if i.firmware.endswith('-dev') else []) + (['编的时候有没提交的改动'] if i.dirty else [])
    have = '、'.join(f"{COMMAND_NAMES.get(n, n)} {v}" for n, v in sorted(i.commands.items()))
    missing = [name for n, name in sorted(COMMAND_NAMES.items()) if n not in i.commands]
    lines = [f"固件：{i.firmware}（{'，'.join(notes)}）",
             f"板子：{i.board}，序列号 {i.serial}",
             f"命令和版本：{have}"]
    if missing:
        why = {'SOUND': 'GPS 插座没设成语音板', 'RX_BIND': '板上没有接收机'}
        lines.append('这块板子现在没有：' + '、'.join(f"{m}（{why[m]}）" if m in why else m for m in missing))
    lines.append(f"开机原因：{reset_cause(i.reset_flags)['text']}（复位标志 0x{i.reset_flags:02x}）")
    return '\n'.join(lines)


def cmd_info(args):
    with connect(args) as client:
        print(info_summary(client.info()))


def boot_line(client):
    """This boot's reset cause (INFO byte 3)."""
    try:
        i = client.info()
    except (ProtocolError, BridgeStatusError, ResponseTimeout) as exc:
        return f'开机原因：读不到（{type(exc).__name__}）'
    return f"开机原因：{reset_cause(i.reset_flags)['text']}（复位标志 0x{i.reset_flags:02x}）"


def cmd_monitor(args):
    # Line-buffered, so a killed monitor keeps every cycle written so far.
    log = open(args.log, 'a', buffering=1) if args.log else None
    last_cycle, last_print, misses = None, 0.0, 0
    with connect(args) as client:
        try:
            while True:
                try:
                    s = read_debug(client)
                except (ResponseTimeout, ProtocolError) as exc:
                    # A corrupted byte makes the board drop that request; replies carry the
                    # sequence number, so a late one cannot answer the next request.
                    misses += 1
                    print(f"{time.strftime('%H:%M:%S')} 读取失败（{type(exc).__name__}），第 {misses} 次，继续", flush=True)
                    if log:
                        log.write(json.dumps({'event': 'read_error', 'error': type(exc).__name__,
                                              'wall_time': time.time()}) + '\n')
                    continue
                s['wall_time'] = time.time()
                if log and s['policy_steps'] != last_cycle:
                    log.write(json.dumps(s) + '\n')
                    last_cycle = s['policy_steps']
                if time.monotonic() - last_print >= 1.0:
                    last_print = time.monotonic()
                    tilt = f"{s['tilt_deg']:4.1f}" if s['tilt_deg'] is not None else ' -- '
                    print(f"{STATES.get(s['state'], s['state'])} | vx {s['cmd'][0]:+.2f} vy {s['cmd'][1]:+.2f} "
                          f"wz {s['cmd'][2]:+.2f} | 倾角 {tilt}° | 推理 {s['policy_cycles'] / s['cpu_mhz'] / 1000:.2f} ms "
                          f"| 丢包 {s['lost_replies']}" + (f" | 停止：{STOPS.get(s['last_stop'])}" if s['last_stop'] else ''),
                          flush=True)
                time.sleep(0.04)
        except KeyboardInterrupt:
            pass
        finally:
            if log:
                log.close()


def cmd_verify(args):
    import numpy as np
    import onnxruntime as ort
    session = ort.InferenceSession(str(args.model), providers=['CPUExecutionProvider'])
    worst, count, last = 0.0, 0, None
    end = time.monotonic() + args.seconds
    with connect(args) as client:
        while time.monotonic() < end:
            s = read_debug(client)
            if s['policy_steps'] != last and s['policy_steps'] > 0:
                last = s['policy_steps']
                obs = np.array(s['obs'], dtype=np.float32).reshape(1, 61)
                want = session.run(None, {'obs': obs})[0].reshape(-1)
                worst = max(worst, float(np.abs(want - np.array(s['action'], dtype=np.float32)).max()))
                count += 1
            time.sleep(0.02)
    if count == 0:
        raise SystemExit('the board ran no policy cycles (is it walking?)')
    verdict = '一致' if worst <= 2e-3 else '不一致'
    print(f'{count} 个周期：板上动作和 onnxruntime 最大相差 {worst:.1e} rad（{math.degrees(worst):.3f}°），{verdict}')
    if worst > 2e-3:
        sys.exit(1)


def decode_model_info(data):
    """MODELS' reply, 130 bytes: progress, the erase the last BEGIN
    started (which is the slot; done and total in bytes; why a reason of servo_bridge.WHY);
    upload_bytes is 0 while no upload is open; then the slot asked about (command: the model's), its
    model (the walker's slots: the self-test error and its counters, prepare_us the last use's
    preparation), the store (read_us the last read into SRAM) and the model's parameters. Times in
    microseconds."""
    if len(data) != struct.calcsize(MODEL_INFO_FORMAT) or data[0] != 1:
        raise ProtocolError('unsupported MODELS reply')
    v = struct.unpack(MODEL_INFO_FORMAT, data)
    keys = ('version', None, None, None, None, None, 'written', 'upload_bytes', 'slot', 'slot_state', 'command', 'weights',
            'selftest_count', 'payload_bytes', 'payload_crc', 'onnx_sha', 'name', 'selftest_error', 'uses', 'not_ready',
            'done', 'timeouts', 'prepare_us', 'jedec0', 'jedec1', 'jedec2', 'holds', 'resident_slot', 'loads',
            'load_failures', 'read_us', 'trigger', 'flags', 'tilt_deg', 'steps', 'min_steps', 'phase_steps', 'mouth_steps',
            'leg_alpha', 'head_alpha')
    r = {key: value for key, value in zip(keys, v) if key is not None}
    r['progress'] = decode_progress(data)
    r['name'] = r['name'].rstrip(b'\0').decode(errors='replace')
    return r


def store_summary(r):
    """The store's part of a MODELS reply: the chip, the upload, the SRAM arena."""
    jedec = (r['jedec0'], r['jedec1'], r['jedec2'])
    chip = FLASH_CHIPS.get(jedec[:2], '未知型号')
    size = f"，{(1 << jedec[2]) // (1 << 20)} MB" if 16 <= jedec[2] <= 31 else ''
    lines = [f"外部 Flash：JEDEC {' '.join(f'{b:02X}' for b in jedec)}（{chip}{size}）"]
    p = r['progress']
    if p['state'] == PROGRESS_RUNNING:
        lines.append(f"正在擦位置 {p['which']}：{p['done'] // 1024} / {p['total'] // 1024} KB")
    elif r['upload_bytes']:
        lines.append(f"正在上传到位置 {p['which']}：已写 {r['written']:,} / {r['upload_bytes']:,} 字节")
    elif p['state'] == PROGRESS_FAILED:
        lines.append(f"上一次擦除（位置 {p['which']}）失败：{why_text(p['why'])}")
    lines.append(f"SRAM 缓冲区现在给位置 {r['resident_slot']}：{HOLDS.get(r['holds'], r['holds'])}；"
                 f"从外部 Flash 读进 SRAM 成功 {r['loads']} 次，失败 {r['load_failures']} 次，"
                 f"最近一次 {r['read_us'] / 1000:.1f} ms（读 + 校验）")
    return '\n'.join(lines)


def params_text(r):
    """A model's parameters in words."""
    if r['command'] == 0:
        parts = ['走路模型']
    else:
        parts = [TRIGGERS.get(r['trigger'], r['trigger']), f"指令{COMMANDS.get(r['command'], r['command'])}"
                 + (f"（{r['phase_steps']} 拍一圈）" if r['command'] == 2 else '')]
        stood = r['flags'] & 1
        parts.append((f"做 {r['steps']} 拍" if r['steps'] else '不限时长')
                     + (f"，站稳 1 秒就结束（至少 {r['min_steps']} 拍" + ('，要膝回位' if r['flags'] & 2 else '') + '）'
                        if stood else ''))
        if r['mouth_steps']:
            parts.append(f"嘴张开 {r['mouth_steps']} 拍")
    parts.append(f"倾斜超过 {r['tilt_deg']}° 松力" if r['tilt_deg'] else '不限倾斜')
    if r['flags'] & 4:
        parts[-1] += '（有摔倒后的动作时按摔倒规则）'
    parts.append(f"平滑 腿 {r['leg_alpha']:.2f} 头 {r['head_alpha']:.2f}")
    return '，'.join(parts)


def model_summary(r, status=None):
    """A slot of a MODELS reply in words; status (STATUS decoded) gives its model's state."""
    line = f"位置 {r['slot']}：{SLOT_STATES.get(r['slot_state'], r['slot_state'])}"
    if r['slot_state'] == 1:
        line += (f"，模型「{r['name']}」，{WEIGHTS.get(r['weights'], r['weights'])}，"
                 f"{r['payload_bytes']:,} 字节，CRC-32 {r['payload_crc']:08x}，ONNX sha256 {r['onnx_sha']:08x}…")
    lines = [line]
    if r['slot_state'] == 1:
        lines.append(f"  {params_text(r)}")
    if r['slot'] < SLOTS and (r['slot_state'] == 1 or r['uses']):
        state = '' if status is None else MODEL_STATUS.get(status['model_status'][r['slot']], '') + '；'
        selftest = f"自检误差 {r['selftest_error']:.1e} rad；" if r['selftest_error'] >= 0 else ''
        timeouts = f"，到时长还没站起来 {r['timeouts']} 次" if r['timeouts'] else ''
        last = f"，最近一次准备 {r['prepare_us'] / 1000:.1f} ms" if r['uses'] else ''
        lines.append(f"  {state}{selftest}要用 {r['uses']} 次，没准备好 {r['not_ready']} 次，"
                     f"做完交回走路 {r['done']} 次{timeouts}{last}")
    return '\n'.join(lines)


def models_request(client, payload):
    return decode_model_info(client.request(MODELS, payload))


def cmd_model_show(args):
    with BridgeClient(open_serial(args.port or find_port(), args.baud), response_timeout=1.0) as client:
        status = decode(client.request(STATUS))
        slots = range(SLOTS) if args.slot is None else [args.slot]
        replies = [models_request(client, bytes([MODELS_READ, slot])) for slot in slots]
    print(store_summary(replies[-1]))
    shown = [r for r in replies if args.slot is not None or r['slot_state'] != 0 or r['slot'] == WALK_SLOT]
    for r in shown:
        print(model_summary(r, status))
    empty = len(replies) - len(shown)
    if empty:
        print(f"另有 {empty} 个位置是空的")


def cmd_model_clear(args):
    with BridgeClient(open_serial(args.port or find_port(), args.baud), response_timeout=1.0) as client:
        try:
            r = models_request(client, bytes([MODELS_CLEAR, args.slot]))
        except BridgeStatusError as exc:
            raise SystemExit(f'没有清空：{exc.text}') from exc
    print(model_summary(r))


def decode_switches(data):
    """SWITCHES' reply: each slot's model's channel in use, as CH numbers (0 without
    a switch or a model; slot 0 is the walk model's, never one); source is ACTION_SOURCES'."""
    if len(data) != struct.calcsize(SWITCHES_FORMAT) or data[0] != 1:
        raise ProtocolError('unsupported SWITCHES reply')
    v = struct.unpack(SWITCHES_FORMAT, data)
    r = dict(version=v[0], source=v[1], channels=list(v[2:2 + SLOTS]), allowed_mask=v[-1])
    r['allowed'] = [n + 1 for n in range(16) if r['allowed_mask'] >> n & 1]
    return r


def switches_summary(r):
    lines = [f"开关通道，跟着各位置上的模型（{ACTION_SOURCES.get(r['source'], r['source'])}）："]
    for slot in range(1, SLOTS):
        if r['channels'][slot]:
            lines.append(f"  位置 {slot}：CH{r['channels'][slot]}")
    if len(lines) == 1:
        lines.append('  没有动作有开关')
    lines.append(f"可以用的通道：{'、'.join(f'CH{n}' for n in r['allowed'])}")
    return '\n'.join(lines)


def cmd_switches(args):
    with connect(args) as client:
        try:
            r = decode_switches(client.request(SWITCHES))
            if args.action == 'set':
                want = list(r['channels'])
                for pair in args.pairs:
                    slot, _, ch = pair.partition('=')
                    if not slot.isdigit() or not ch.isdigit() or not 1 <= int(slot) < SLOTS:
                        raise SystemExit(f'写成 位置=通道，比如 1=7（位置 1-{SLOTS - 1}，通道 0 是不要开关）：{pair}')
                    want[int(slot)] = int(ch)
                r = decode_switches(client.request(SWITCHES, bytes(want)))
        except BridgeStatusError as exc:
            if exc.because('VALUE'):
                raise SystemExit(f'通道不能用：每个动作要用不同的通道，空位置不能设，只能选 {"、".join(f"CH{n}" for n in r["allowed"])}') from exc
            raise SystemExit(f'没有保存：{exc.text}；还在用原来的通道') from exc
    print(switches_summary(r))


def decode_cues(data):
    """SOUND 04/05's reply, 226 bytes: where the action settings came from
    (ACTION_SOURCES), then for each slot 0-14 its model's calls at each moment (CUE_MOMENTS): CUE_TRACKS track
    numbers, the calls first and 0 after them; the walk slot and empty slots are all 0."""
    n, k = len(CUE_MOMENTS), CUE_TRACKS
    if len(data) != 1 + SLOTS * n * k:
        raise ProtocolError('unsupported SOUND cue table')
    at = lambda slot, i: 1 + k * (n * slot + i)  # noqa: E731
    return {'source': data[0],
            'cues': [{m: list(data[at(slot, i):at(slot, i) + k]) for i, m in enumerate(CUE_MOMENTS)} for slot in range(SLOTS)]}


def call_text(track):
    """A call in words: its kind, and which of the kind's calls when there are several (greet_f: 打招呼 6)."""
    tracks = FACTORY_BANK['tracks']
    t = tracks[track - 1] if 1 <= track <= len(tracks) else None
    if t is None or t['category'] == 'alert':
        return f'第 {track} 首'
    kin = sorted(x['name'] for x in tracks if x['kind'] == t['kind'])
    return SOUND_KIND_NAMES[t['kind']] + (f" {kin.index(t['name']) + 1}" if len(kin) > 1 else '')


def cue_text(calls):
    """A moment's calls in words, with their names for sound cues set; 不配 for none."""
    named = [f"{call_text(t)}（{FACTORY_BANK['tracks'][t - 1]['name'] if t <= len(FACTORY_BANK['tracks']) else t}）"
             for t in calls if t]
    return '、'.join(named) if named else '不配'


def cue_tracks(text):
    """The value of SLOT.MOMENT=...: none, one of the preset mixes (its three calls), or up to CUE_TRACKS calls
    by name or track number, comma-separated, none twice. None if it is not one of them."""
    if text == 'none':
        return [0] * CUE_TRACKS
    if text in SOUND_MIXES:
        return list(SOUND_MIXES[text])
    tracks = [int(p) if p.isdigit() else SOUND_CALLS.get(p) for p in text.split(',')]
    if len(tracks) > CUE_TRACKS or len(set(tracks)) != len(tracks) or any(t not in SOUND_CALLS.values() for t in tracks):
        return None
    return tracks + [0] * (CUE_TRACKS - len(tracks))


def cue_moments(r):
    """The moments a slot's model has (MODELS decoded, a model in it): start and done always, the mouth
    closing if it opens the mouth, holding and releasing the switch for the hold command."""
    return [m for m in CUE_MOMENTS if m in ('start', 'done') or (m == 'mouth' and r['mouth_steps'])
            or (m in ('hold', 'release') and r['command'] == 3)]


def cues_summary(r, models):
    lines = [f"动作配音，跟着各位置上的模型（{ACTION_SOURCES.get(r['source'], r['source'])}）："]
    for slot in range(1, SLOTS):
        model = models.get(slot)
        cues = r['cues'][slot]
        if model is None and not any(any(c) for c in cues.values()):
            continue
        moments = cue_moments(model) if model else CUE_MOMENTS
        said = '，'.join(f"{CUE_MOMENT_NAMES[m]} {cue_text(cues[m])}" for m in moments)
        unused = [m for m in CUE_MOMENTS if m not in moments and any(cues[m])]
        if unused:
            said += '；这个模型没有的时刻：' + '，'.join(f"{CUE_MOMENT_NAMES[m]} {cue_text(cues[m])}" for m in unused)
        lines.append(f"  位置 {slot}" + (f"「{model['name']}」" if model else '（空的）') + f"：{said}")
    return '\n'.join(lines)


def cmd_sound_cues(args, client):
    try:
        r = decode_cues(client.request(SOUND, bytes([SOUND_CUES_READ])))
        if args.cues_action == 'set':
            table = [[list(r['cues'][slot][m]) for m in CUE_MOMENTS] for slot in range(SLOTS)]
            for pair in args.pairs:
                where, _, value = pair.partition('=')
                slot, _, moment = where.partition('.')
                tracks = cue_tracks(value)
                if not slot.isdigit() or not 1 <= int(slot) < SLOTS or moment not in CUE_MOMENTS or tracks is None:
                    raise SystemExit(f"写成 位置.时刻=声音，比如 1.start=inquire_d,inquire_i,greet_f、2.start=roll、4.hold=none"
                                     f"（时刻：{'、'.join(CUE_MOMENTS)}；声音：最多 {CUE_TRACKS} 段叫声，写名字（sound list）或者曲目号，"
                                     f"用逗号隔开、不重复；或者预设混搭 {'、'.join(SOUND_MIXES)}；none 是不配）：{pair}")
                table[int(slot)][CUE_MOMENTS.index(moment)] = tracks
            flat = [t for slot in table for moment in slot for t in moment]
            r = decode_cues(client.request(SOUND, bytes([SOUND_CUES_SAVE] + flat)))
        status = decode(client.request(STATUS))
        models = {slot: models_request(client, bytes([MODELS_READ, slot])) for slot in range(1, SLOTS)
                  if status['model_status'][slot] != 0}
    except BridgeStatusError as exc:
        raise SystemExit(f"{'没有保存' if args.cues_action == 'set' else '读不了'}：{exc.text}") from exc
    print(cues_summary(r, {slot: m for slot, m in models.items() if m['slot_state'] == 1}))


def decode_aux_port(data):
    """AUX_PORT's reply: the role and baud rate in use since boot, the
    saved ones the next start will use, where the first came from (SETTING_SOURCES), and the baud rates
    this firmware offers a computer. Saves have no limit, so no count of what is left."""
    head = struct.calcsize(AUX_PORT_FORMAT)
    if len(data) < head or data[0] != 1:
        raise ProtocolError('unsupported AUX_PORT reply')
    keys = ('version', 'role', 'saved_role', 'source', 'baud', 'saved_baud', 'baud_count')
    r = dict(zip(keys, struct.unpack_from(AUX_PORT_FORMAT, data)))
    if len(data) != head + 4 * r['baud_count']:
        raise ProtocolError('AUX_PORT reply does not match its baud rate count')
    r['bauds'] = list(struct.unpack_from(f"<{r['baud_count']}I", data, head))
    return r


def aux_port_text(role, baud):
    name = AUX_ROLE_NAMES.get(AUX_ROLES.get(role), f'未知（{role}）')
    return f'{name}，{baud} 波特' if role == 3 else name


def aux_port_summary(r):
    lines = [f"GPS 插座（UART7）现在用作：{aux_port_text(r['role'], r['baud'])}（{SETTING_SOURCES.get(r['source'], r['source'])}）"]
    if (r['saved_role'], r['saved_baud']) != (r['role'], r['baud']):
        lines.append(f"已保存、重启后生效：{aux_port_text(r['saved_role'], r['saved_baud'])}")
    lines.append(f"电脑可以用的波特率：{'、'.join(str(b) for b in r['bauds'])}")
    return '\n'.join(lines)


def cmd_aux(args):
    with connect(args) as client:
        try:
            r = decode_aux_port(client.request(AUX_PORT))
            if args.action == 'set':
                role = {name: number for number, name in AUX_ROLES.items()}[args.role]
                if args.role != 'computer' and args.rate is not None:
                    raise SystemExit('只有 computer 要波特率')
                baud = (args.rate or AUX_DEFAULT_BAUD) if args.role == 'computer' else 0
                if args.role == 'computer' and baud not in r['bauds']:
                    raise SystemExit(f"波特率只能选 {'、'.join(str(b) for b in r['bauds'])}")
                r = decode_aux_port(client.request(AUX_PORT, struct.pack('<BI', role, baud)))
        except BridgeStatusError as exc:
            if exc.because('VALUE'):
                raise SystemExit('板子不接受这个用途或波特率') from exc
            raise SystemExit(f'没有保存：{exc.text}；设置没有变') from exc
    print(aux_port_summary(r))
    if args.action == 'set' and (r['saved_role'], r['saved_baud']) != (r['role'], r['baud']):
        print('重启后生效：断电再上电，或者拔插 USB（没接电池时）')


SERVO_RESULTS = {0: '读到', 1: '没回应', 2: '回包坏了', 3: '总线错误'}
SERVO_INFO_ADDRESS, SERVO_INFO_REGISTERS = 56, 15


def decode_drive(data):
    """DRIVE's reply: a STATUS, the same bytes a STATUS request would have had."""
    return decode(data)


def decode_servo_info(data):
    """SERVO_INFO (docs/protocol.md): version 1, a count, then per servo its ID, the
    result and the raw registers 56..70."""
    from servo_check import CPD, signed
    if len(data) < 2 or data[0] != 1 or len(data) != 2 + 17 * data[1]:
        raise ProtocolError('unsupported SERVO_INFO version or length')
    rows = []
    for offset in range(2, len(data), 17):
        sid, result, regs = data[offset], data[offset + 1], data[offset + 2:offset + 17]
        row = {'id': sid, 'result': result}
        if result == 0:
            reg = lambda address: regs[address - SERVO_INFO_ADDRESS]  # noqa: E731
            position = signed(reg(56), reg(57))
            load = reg(60) | reg(61) << 8
            row.update(position=position, deg_off_2047=(position - 2047) / CPD, speed=signed(reg(58), reg(59)),
                       load_percent=(-1 if load & 0x400 else 1) * (load & 0x3FF) / 10, voltage_v=reg(62) / 10,
                       temperature_c=reg(63), status=reg(65), current_raw=reg(69) | reg(70) << 8)
        rows.append(row)
    return rows


def _cell(text, width, right=True):
    """Pad to a terminal width: CJK characters take two columns."""
    import unicodedata
    text = str(text)
    gap = width - sum(2 if unicodedata.east_asian_width(c) in 'WF' else 1 for c in text)
    return ' ' * gap + text if right else text + ' ' * gap


def servo_table(rows):
    from servo_check import JOINTS
    widths = (3, 16, 8, 6, 9, 6, 8, 6, 5, 5, 10)
    head = ('ID', '关节', '结果', '位置', '相对2047', '速度', '负载', '电压', '温度', '状态', '电流原始值')
    line = lambda cells: ' '.join(_cell(c, w, k not in (1, 2)) for k, (c, w) in enumerate(zip(cells, widths)))  # noqa: E731
    lines = [line(head)]
    for r in rows:
        cells = [r['id'], JOINTS.get(r['id'], '?'), SERVO_RESULTS.get(r['result'], r['result'])]
        if not r['result']:
            cells += [r['position'], f"{r['deg_off_2047']:+.1f}°", r['speed'], f"{r['load_percent']:+.1f}%",
                      f"{r['voltage_v']:.1f}V", f"{r['temperature_c']}°C", f"0x{r['status']:02x}", r['current_raw']]
        lines.append(line(cells).rstrip())
    return '\n'.join(lines)


def cmd_servos(args):
    with connect(args) as client:
        try:
            rows = decode_servo_info(client.request(SERVO_INFO))
        except BridgeStatusError as exc:
            raise SystemExit(f'读不了舵机：{exc.text}') from exc
    print(servo_table(rows))
    if rows and all(r['result'] == 1 for r in rows):
        print('舵机都没回应：舵机没上电吗（只插了 USB、没接电池）？')


def decode_build_info(data):
    """One BUILD_INFO reply (docs/protocol.md): version, total length, offset, and the text from there."""
    if len(data) < 5 or data[0] != 1:
        raise ProtocolError('unsupported BUILD_INFO reply')
    total, offset = struct.unpack_from('<HH', data, 1)
    chunk = bytes(data[5:])
    if offset + len(chunk) > total:
        raise ProtocolError('BUILD_INFO chunk runs past the text')
    return {'total': total, 'offset': offset, 'text': chunk}


def read_build_info(client):
    """The whole BUILD_INFO text: chunks from offset 0 until the total. None for firmware before
    2026-11-17, which does not know the command."""
    text = b''
    try:
        while True:
            reply = decode_build_info(client.request(BUILD_INFO, struct.pack('<H', len(text)) if text else b''))
            if reply['offset'] != len(text):
                raise ProtocolError('BUILD_INFO answered another offset')
            text += reply['text']
            if len(text) >= reply['total'] or not reply['text']:
                break
    except BridgeStatusError as exc:
        if exc.status == NO_COMMAND:
            return None
        raise
    if len(text) != reply['total']:
        raise ProtocolError('BUILD_INFO text is shorter than its total')
    return text.decode('ascii')


def cmd_build(args):
    with connect(args) as client:
        text = read_build_info(client)
    if text is None:
        raise SystemExit('这个固件没有 BUILD_INFO（2026-11-17 起用 CMake 编的固件才有）')
    print(text, end='')


def rc_link(reply):
    """RC (docs/protocol.md): the link statistics' age in ms (None before the first
    frame) and the uplink link quality in percent, from the 68-byte snapshot."""
    if len(reply) != 68 or reply[0] != 1:
        raise ProtocolError('unsupported RC snapshot')
    has_link = bool(reply[1] & 2)
    age = struct.unpack_from('<I', reply, 8)[0]
    return (age if has_link else None), reply[24 + 2]


def cmd_rx_bind(args):
    with connect(args) as client:
        try:
            client.request(RX_BIND)
        except BridgeStatusError as exc:
            raise SystemExit(f'不能对频：{exc.text}') from exc
        print('已发对频命令。接收机进入对频后会断开当前遥控器，请在遥控器上选 Bind 开始对频。')
        # 对频成功的判断：链路先断（接收机进入对频），再恢复（和新遥控器连上）
        dropped = False
        deadline = time.monotonic() + args.timeout
        while time.monotonic() < deadline:
            age, lq = rc_link(client.request(RC))
            if not dropped and (age is None or age > 1000):
                dropped = True
                print('链路已断开：接收机在对频。')
            elif dropped and age is not None and age < 500:
                print(f'对频成功：链路已恢复，上行链路质量 {lq}%。')
                return
            time.sleep(0.5)
    if not dropped:
        raise SystemExit(f'{args.timeout:g} 秒内链路一直没断：接收机可能没收到对频命令（PA0 没接到接收机？ELRS 版本太老？）')
    raise SystemExit(f'{args.timeout:g} 秒内没有遥控器连上：接收机还在对频，或者已经退出对频')


# CALIBRATE (docs/protocol.md)
CAL_READ, CAL_JOINTS, CAL_LEVEL, CAL_NOSE = range(4)
CAL_SET_JOINT, CAL_SAVE, CAL_RESET, CAL_CANCEL = range(4, 8)  # setting a joint is 4 (8 before)
CAL_KINDS = (('joints', 1, '关节'), ('imu', 2, 'IMU'))
CAL_POSES = {'model-zero': 0, 'straight-legs': 1}
CAL_POSE_NAMES = {0: '模型零点姿势', 1: '直腿姿势'}
CAL_STORAGE = {0: '没有记录', 1: '正常', 2: '坏了，都用编译期默认', 3: '版本不认识，都用编译期默认',
               4: '片外 Flash 读不了，都用编译期默认', 5: '最新一条坏了，用的是前一条'}
CAL_SOURCES = {0: '编译期默认', 1: '板上存储', 2: '存了但没通过检查，用编译期默认'}
CAL_CAPTURES = {0: '', 1: '关节', 2: 'IMU 放平', 3: 'IMU 低头'}
CAL_FLAGS = ((2, '动了'), (4, '零点不在 0..4095'), (8, '窗口不合理'), (16, '窗口截过 0/4095'))


CAL_HEAD_BYTES, CAL_SET_BYTES, CAL_REPORT_BYTES = 21, 177, 260


def decode_calib(data):
    """CALIBRATE's reply: progress, the capture (which is CAL_CAPTURES', done and
    total in ms, why a reason of servo_bridge.WHY), the calibration's state, then for reads a
    calibration set or the capture report (its results reasons too)."""
    if len(data) < CAL_HEAD_BYTES or data[0] != CALIBRATE_VERSION:
        raise ProtocolError('unsupported CALIBRATE version or length')
    keys = ('storage', 'src_joints', 'src_imu', 'preview', 'imu_done')
    r = dict(zip(keys, data[12:17]), version=data[0], progress=decode_progress(data))
    r['samples'], r['stored_joints'] = struct.unpack_from('<2H', data, 17)
    b = data[CAL_HEAD_BYTES:]
    if len(b) == CAL_SET_BYTES:
        r['present'] = b[0]
        r['date'], r['imu_id'] = struct.unpack_from('<2I', b, 1)
        r['joints'] = [dict(zip(('id', 'sign', 'zero', 'lo', 'hi'), struct.unpack_from('<BbHHH', b, 9 + 8 * k)))
                       for k in range(15)]
        values = struct.unpack_from('<12f', b, 9 + 8 * 15)
        r['rotation'] = [values[0:3], values[3:6], values[6:9]]
        r['gyro_bias_dps'] = values[9:12]
    elif len(b) == CAL_REPORT_BYTES:
        r['joint_state'], r['joint_result'], r['joint_pose'] = b[0], b[1], b[2]
        r['joint_mask'] = struct.unpack_from('<H', b, 3)[0]
        r['report'] = [dict(zip(('median', 'spread', 'zero', 'lo', 'hi', 'flags'), struct.unpack_from('<hHhhhB', b, 5 + 11 * k)))
                       for k in range(15)]
        for name, offset in (('level', 170), ('nose', 210)):
            v = struct.unpack_from('<HBB3f3f3f', b, offset)
            r[name] = dict(samples=v[0], state=v[1], result=v[2], accel_g=v[3:6], gyro_dps=v[6:9],
                           std_accel_g=v[9], std_gyro_dps=v[10], max_angle_deg=v[11])
        r['solve_state'], r['solve_result'] = b[250], b[251]
        r['tilt_deg'], r['gyro_diff_dps'] = struct.unpack_from('<2f', b, 252)
    elif b:
        raise ProtocolError(f'CALIBRATE reply of {len(data)} bytes')
    return r


def calib_request(client, payload):
    try:
        return decode_calib(client.request(CALIBRATE, bytes(payload)))
    except BridgeStatusError as exc:
        if exc.because('VALUE'):
            raise SystemExit('参数不对：关节掩码 1–0x7FFF、关节的零点要在 0..4095') from exc
        raise SystemExit(f'板子拒绝：{exc.text}；什么都没改') from exc


def calib_state_lines(r):
    lines = [f"存储：{CAL_STORAGE.get(r['storage'], r['storage'])}"]
    for (key, _, name), src in zip(CAL_KINDS, (r['src_joints'], r['src_imu'])):
        extra = ''
        if key == 'joints' and r['stored_joints']:
            extra = f"（{'全部' if r['stored_joints'] == 0x7FFF else '、'.join(str(JOINT_IDS[k]) for k in range(15) if r['stored_joints'] >> k & 1)}）"
        lines.append(f"  {name}：{CAL_SOURCES.get(src, src)}{extra}")
    ready = [name for _, bit, name in CAL_KINDS if r['preview'] & bit]
    if ready:
        lines.append(f"预览里有：{'、'.join(ready)}（calib save 保存）")
    return lines


JOINT_IDS = (20, 21, 22, 23, 24, 10, 11, 12, 13, 14, 30, 31, 32, 33, 34)


def calib_set_lines(r, compiled=None):
    from servo_check import CPD, JOINTS
    lines = [f"关节（日期 {r['date']}）：" if r['present'] & 1 else '关节：（预览里没有）']
    if r['present'] & 1:
        for k, j in enumerate(r['joints']):
            deg = sorted(j['sign'] * (v - j['zero']) / CPD for v in (j['lo'], j['hi']))
            line = f"  {j['id']:3d} {JOINTS.get(j['id'], '?'):16s} 零点 {j['zero']:5d}  窗口 {j['lo']:5d}..{j['hi']:5d}（{deg[0]:+7.1f}..{deg[1]:+6.1f}°）"
            if compiled is not None and compiled[k]['zero'] != j['zero']:
                line += f"  比编译期 {(j['zero'] - compiled[k]['zero']) * j['sign'] / CPD:+.1f}°"
            lines.append(line)
    if r['present'] & 2:
        rows = '；'.join(' '.join(f'{v:+.4f}' for v in row) for row in r['rotation'])
        lines.append(f"IMU（标识 {r['imu_id']:08x}）：旋转矩阵 {rows}；陀螺仪零偏 "
                     f"{' '.join(f'{v:+.3f}' for v in r['gyro_bias_dps'])} dps")
    return lines


def cmd_calib_show(args):
    which = 1 if args.default else 2 if args.preview else 0
    with connect(args) as client:
        r = calib_request(client, [CAL_READ, which])
        compiled = calib_request(client, [CAL_READ, 1])['joints'] if which != 1 else None
    title = {0: '正在用的标定', 1: '编译进固件的标定（默认）', 2: '预览（还没保存）'}[which]
    print('\n'.join(calib_state_lines(r) + [title + '：'] + calib_set_lines(r, compiled)))


def calib_set_joint(client, joint_id, zero):
    """SET_JOINT: one joint's zero into the preview; the board puts the firmware's window around it
    (until then the window came with it, 8 bytes)."""
    return calib_request(client, [CAL_SET_JOINT, joint_id] + list(struct.pack('<H', zero)))


def joint_list(text):
    ids = [int(v) for v in text.split(',')]
    if any(i not in JOINT_IDS for i in ids):
        raise SystemExit(f'关节 ID 只能是 {JOINT_IDS}')
    return ids


def cmd_calib_set_joint(args):
    joint_list(str(args.joint))
    with connect(args) as client:
        calib_set_joint(client, args.joint, args.zero)
        preview = calib_request(client, [CAL_READ, 2])
        compiled = calib_request(client, [CAL_READ, 1])['joints']
    print('\n'.join(['预览：'] + calib_set_lines(preview, compiled)))
    print('没有保存。确认没问题后：onboard.py calib save --joints')


def calib_capture(client, start):
    """Start a capture, wait until it ends (Ctrl-C cancels it), and return the report."""
    calib_request(client, start)
    shown = [-1]

    def running(p):
        step = p['done'] * 10 // max(p['total'], 1)
        if step != shown[0]:
            print(f"{CAL_CAPTURES[p['which']]}采样中：{p['done'] / 1000:.1f} / {p['total'] / 1000:.1f} 秒", flush=True)
            shown[0] = step

    try:
        return decode_calib(wait_done(lambda: client.request(CALIBRATE, bytes([CAL_READ, 3])), running=running))
    except KeyboardInterrupt:
        calib_request(client, [CAL_CANCEL])
        raise SystemExit('已取消采样')


def cmd_calib_joint_zero(args):
    names = {'all': 0x7FFF, 'legs': 0x03FF, 'head': 0x7C00}
    if args.joints in names:
        mask = names[args.joints]
    else:
        ids = [int(v) for v in args.joints.split(',')]
        if any(i not in JOINT_IDS for i in ids):
            raise SystemExit(f'关节 ID 只能是 {JOINT_IDS}')
        mask = sum(1 << JOINT_IDS.index(i) for i in ids)
    from servo_check import JOINTS
    print(f"保持{CAL_POSE_NAMES[CAL_POSES[args.pose]]}不动，读 1 秒…", flush=True)
    with connect(args) as client:
        r = calib_capture(client, [CAL_JOINTS, mask & 0xFF, mask >> 8, CAL_POSES[args.pose]])
        compiled = calib_request(client, [CAL_READ, 1])['joints']
        preview = calib_request(client, [CAL_READ, 2]) if r['progress']['state'] == PROGRESS_DONE else None
    for k, j in enumerate(r['report']):
        if not j['flags'] & 1:
            continue
        problems = '、'.join(text for bit, text in CAL_FLAGS if j['flags'] & bit)
        print(f"  {JOINT_IDS[k]:3d} {JOINTS[JOINT_IDS[k]]:16s} 中位数 {j['median']:5d}  散布 {j['spread']:3d}  零点 {j['zero']:5d}"
              f"（编译期 {compiled[k]['zero']:5d}）  窗口 {j['lo']:5d}..{j['hi']:5d}" + (f"  {problems}" if problems else ''))
    if r['progress']['state'] != PROGRESS_DONE:
        raise SystemExit(f"采样失败：{why_text(r['progress']['why'])}")
    print('\n'.join(['预览：'] + calib_set_lines(preview, compiled)))
    print('没有保存。确认没问题后：onboard.py calib save --joints')


def imu_pose_line(name, p):
    return (f"{name}：{p['samples']} 个样本，平均加速度 {' '.join(f'{v:+.4f}' for v in p['accel_g'])} g，"
            f"平均角速度 {' '.join(f'{v:+.3f}' for v in p['gyro_dps'])} dps，加速度标准差 {p['std_accel_g']:.4f} g，"
            f"角速度标准差 {p['std_gyro_dps']:.3f} dps，方向偏差最大 {p['max_angle_deg']:.2f}°")


def cmd_calib_imu(args):
    level = args.action == 'imu-level'
    print(f"{'放平' if level else '低头 10–50°（推荐 30°）'}扶稳，采 10 秒…", flush=True)
    with connect(args) as client:
        r = calib_capture(client, [CAL_LEVEL if level else CAL_NOSE])
        preview = calib_request(client, [CAL_READ, 2]) if r['solve_state'] == 1 else None
    print(imu_pose_line('放平' if level else '低头', r['level' if level else 'nose']))
    if r['solve_state']:
        print(f"低头角度 {r['tilt_deg']:.1f}°，两次陀螺仪平均值差 {r['gyro_diff_dps']:.3f} dps")
    if r['progress']['state'] != PROGRESS_DONE:
        raise SystemExit(f"这一步失败：{why_text(r['progress']['why'])}，重采这一步")
    if preview is None:
        print('这一步采好了。' + ('接着低头：onboard.py calib imu-nose' if level else '还要放平：onboard.py calib imu-level'))
        return
    print('\n'.join(['预览：'] + calib_set_lines(preview)))
    print('没有保存。确认没问题后：onboard.py calib save --imu')


def cal_kinds(args, default):
    kinds = sum(bit for key, bit, _ in CAL_KINDS if getattr(args, key))
    return kinds or default


def cmd_calib_save(args):
    date = int(time.strftime('%Y%m%d'))
    with connect(args) as client:
        before = calib_request(client, [CAL_READ, 0])
        kinds = cal_kinds(args, before['preview'])
        if not kinds:
            raise SystemExit('预览里什么都没有：先做 joint-zero，或者 imu-level 和 imu-nose')
        calib_request(client, [CAL_SAVE, kinds] + list(struct.pack('<I', date)))  # a failure exits from there
        now = calib_request(client, [CAL_READ, 0])
    print(f"已保存（{'、'.join(name for _, bit, name in CAL_KINDS if kinds & bit)}，日期 {date}），已经生效：")
    print('\n'.join(calib_state_lines(now)))


def cmd_calib_reset(args):
    kinds = cal_kinds(args, 3)
    with connect(args) as client:
        r = calib_request(client, [CAL_RESET, kinds])  # a failure exits from there
    print(f"已恢复成编译期默认（{'、'.join(name for _, bit, name in CAL_KINDS if kinds & bit)}），已经生效：")
    print('\n'.join(calib_state_lines(r)))


def cmd_calib(args):
    if args.action == 'cancel':
        with connect(args) as client:
            r = calib_request(client, [CAL_CANCEL])
        p = r['progress']
        print(f"采样：{CAL_CAPTURES.get(p['which']) or '没有'}，{PROGRESS_STATES.get(p['state'], p['state'])}"
              + (f"（{why_text(p['why'])}）" if p['state'] == PROGRESS_FAILED else ''))
        return
    {'show': cmd_calib_show, 'joint-zero': cmd_calib_joint_zero, 'imu-level': cmd_calib_imu, 'imu-nose': cmd_calib_imu,
     'set-joint': cmd_calib_set_joint,
     'save': cmd_calib_save, 'reset': cmd_calib_reset}[args.action](args)


def check_model_file(data, slot):
    """The header and payload checks the board makes, before sending anything; slot None is slot 0
    for the walk model (command 0), else left for the board's first empty one. Returns header,
    payload and the slot."""
    header, payload = data[:MODEL_HEADER_BYTES], data[MODEL_HEADER_BYTES:]
    if len(data) <= MODEL_HEADER_BYTES or header[:4] != b'DOMF':
        raise SystemExit('不是模型文件（用 cmake --build --preset host --target models 生成）')
    if struct.unpack_from('<I', header, 124)[0] != zlib.crc32(header[:124]):
        raise SystemExit('模型文件的文件头损坏')
    if struct.unpack_from('<H', header, 4)[0] != MODEL_FORMAT_VERSION:
        raise SystemExit(f'模型文件的格式不是第 {MODEL_FORMAT_VERSION} 版：用这一版的 models 目标重新生成')
    walk = header[8] == 0
    length, crc = struct.unpack_from('<II', header, 12)
    if length != len(payload) or zlib.crc32(payload) != crc:
        raise SystemExit('模型文件不完整或损坏：长度或 CRC-32 和文件头不符')
    if slot is None and walk:
        slot = WALK_SLOT
    if slot is not None and (slot == WALK_SLOT) != walk:
        raise SystemExit('走路模型只放位置 0' if walk else '位置 0 只放走路模型，动作放 1-14')
    return header, payload, slot


def first_empty_slot(client):
    """The first action slot without a model."""
    for slot in range(1, SLOTS):
        if models_request(client, bytes([MODELS_READ, slot]))['slot_state'] == 0:
            return slot
    raise SystemExit('动作的位置都满了：用 model clear --slot N 空出一个，或者 --slot 指定要换掉的')


def cmd_model_upload(args):
    data = args.file.read_bytes()
    header, payload, args.slot = check_model_file(data, args.slot)
    # The commit reads the whole payload back before it answers.
    with BridgeClient(open_serial(args.port or find_port(), args.baud), response_timeout=2.0) as client:
        if args.slot is None:
            args.slot = first_empty_slot(client)
        t0 = time.monotonic()
        try:
            models_request(client, bytes([MODELS_BEGIN, args.slot]) + header)
        except BridgeStatusError as exc:
            if exc.because('MODEL_KIND'):
                raise SystemExit('板子拒绝：位置 0 只放走路模型，别的位置只放动作') from exc
            raise SystemExit(f'开始上传失败：{exc.text}') from exc
        print(f"擦除位置 {args.slot}…", flush=True)
        r = decode_model_info(wait_done(lambda: client.request(MODELS, bytes([MODELS_READ, args.slot])), every=0.1))
        if r['progress']['state'] != PROGRESS_DONE:
            raise SystemExit(f"擦除失败：{why_text(r['progress']['why'])}")
        t1 = time.monotonic()
        shown = -1
        for offset in range(0, len(payload), MODEL_PAGE):
            page = bytes([MODELS_WRITE]) + struct.pack('<I', offset) + payload[offset:offset + MODEL_PAGE]
            for _ in range(100):
                try:
                    r = models_request(client, page)
                    break
                except ResponseTimeout:
                    continue  # the board accepts the same page again
                except BridgeStatusError as exc:
                    if not exc.because('FLASH_BUSY'):
                        raise SystemExit(f'写入失败（第 {offset:,} 字节）：{exc.text}') from exc
                    time.sleep(0.02)  # the board is reading the walk model back
            else:
                raise SystemExit('板子一直不接受写入：片外 Flash 一直在忙')
            percent = (offset + MODEL_PAGE) * 100 // len(payload) // 10 * 10
            if percent != shown:
                print(f'写入：{min(percent, 100)}%', flush=True)
                shown = percent
        t2 = time.monotonic()
        try:
            r = models_request(client, bytes([MODELS_COMMIT]))
        except BridgeStatusError as exc:
            raise SystemExit(f'上传失败：{exc.text}；位置 {args.slot} 现在是空的') from exc
        t3 = time.monotonic()
        status = decode(client.request(STATUS))  # whether the model is ready is STATUS's
    print(f"擦除 {t1 - t0:.2f} 秒，写入 {t2 - t1:.2f} 秒，读回校验 {t3 - t2:.2f} 秒")
    print(model_summary(r, status))
    if args.slot < SLOTS and status['model_status'][args.slot] != 1:
        sys.exit(1)
    print('上传完成')


def sound_frames(data):
    """The audio board's replies: (command, parameter) of each 7E FF 06 .. EF frame in the bytes."""
    frames, i = [], 0
    while i + 8 <= len(data):
        if data[i] == 0x7E and data[i + 1] == 0xFF and data[i + 2] == 0x06:
            end = 9 if i + 9 < len(data) and data[i + 9] == 0xEF else 7
            if data[i + end] == 0xEF:
                frames.append((data[i + 3], data[i + 5] << 8 | data[i + 6]))
                i += end + 1
                continue
        i += 1
    return frames


def sound_track(name):
    """A track number, or the number of a name in sounds/tracks.json; a kind (the name
    without its _a.._l variant) picks one of its tracks at random."""
    if name.isdigit():
        return int(name), None
    tracks = json.loads(TRACKS_FILE.read_text())
    pool = [t for t in tracks if t['name'] == name] or [t for t in tracks if t['name'].rsplit('_', 1)[0] == name]
    if not pool:
        raise SystemExit(f'sounds/tracks.json 里没有 {name}（sound list 看全部）')
    chosen = random.choice(pool)
    return chosen['track'], chosen['name']


def cmd_sound(args):
    if args.action == 'list':
        for t in json.loads(TRACKS_FILE.read_text()):
            print(f"{t['track']:3d}  {t['name']:12s} {t['seconds']:5.2f} s")
        return
    if args.action == 'cues':
        with connect(args) as client:
            cmd_sound_cues(args, client)
        return
    flags = (1 if args.pin == 'r7' else 0) | (2 if args.no_check else 0) | (4 if args.ack else 0)

    def call(client, payload=b''):
        try:
            return client.request(SOUND, payload)
        except BridgeStatusError as exc:
            raise SystemExit(f'语音板：{exc.text}') from exc

    def send(client, command, parameter=0):
        return call(client, struct.pack('<BHB', command, parameter, flags))

    def collect(client):
        time.sleep(0.3)
        return call(client)

    with connect(args) as client:
        if args.action == 'play':
            if args.volume is not None:
                send(client, AUDIO_VOLUME, args.volume)
                time.sleep(0.1)
            track, name = sound_track(args.track)
            send(client, AUDIO_PLAY, track)
            print(f'已发：放第 {track} 首' + (f'（{name}）' if name else '') + f'，{args.pin.upper()} 发出')
        elif args.action == 'volume':
            send(client, AUDIO_VOLUME, args.level)
            print(f'已发：音量 {args.level}（{args.pin.upper()} 发出）')
        elif args.action == 'stop':
            send(client, AUDIO_STOP)
            print('已发：停止')
        else:
            call(client)  # drop older bytes
            heard = False
            for command, name in AUDIO_QUERIES.items():
                send(client, command)
                data = collect(client)
                answers = [f'0x{c:02X} {p}' for c, p in sound_frames(data)]
                heard = heard or bool(data)
                print(f'{name}（0x{command:02X}）：' + ('，'.join(answers) if answers else
                                                       (data.hex(' ') if data else '没有回答')))
            if not heard:
                print('一个字节都没收到：音频板的 TX 可能没接到另一根线上（只接了一根线时就是这样），'
                      '或者板子没上电；也可以试试 --pin r7')
            return
        if args.ack:
            data = collect(client)
            print('回答：' + (data.hex(' ') if data else '没有'))


def cmd_stop(args):
    with connect(args) as client:
        client.disarm()
    print('已发送松力：机器鸭马上松力。要重新站起，先把 CH5 拨到关，再拨开')


def cmd_dfu(args):
    with connect(args) as client:
        try:
            client.request(BOOTLOADER, b'DFU!')
        except BridgeStatusError as exc:
            raise SystemExit(f'板子拒绝进 DFU：{exc.text}') from exc
    print('板子将在 0.1 秒后重启进入 DFU；接着在固件的编译目录上运行 flash 目标（cmake --build … --target flash）')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--port', help='serial device, e.g. /dev/cu.usbmodem1101, or /dev/ttyS4 on the Radxa')
    parser.add_argument('--baud', type=int, default=115200, help='1500000 for the Radxa UART; ignored by USB')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('status')
    sub.add_parser('info', help='who the board is and what it can do: firmware version, serial number, commands (INFO)')
    m = sub.add_parser('monitor')
    m.add_argument('--log', type=Path, help='append every new cycle as JSON lines')
    v = sub.add_parser('verify')
    v.add_argument('--seconds', type=float, default=10.0)
    v.add_argument('--model', type=Path, default=DEFAULT_MODEL)
    sub.add_parser('stop')
    sub.add_parser('dfu')
    model = sub.add_parser('model').add_subparsers(dest='action', required=True)
    show = model.add_parser('show')
    show.add_argument('--slot', type=int, choices=range(32), metavar='0..31', help='default: the slots with a model')
    upload = model.add_parser('upload')
    upload.add_argument('file', type=Path, help='model file from the models target, e.g. build/models/pick_ox1120_7500-int8-g32.bin')
    upload.add_argument('--slot', type=int, choices=range(32), metavar='0..31',
                        help='default: 0 for the walk model, the first empty one for an action')
    clear = model.add_parser('clear')
    clear.add_argument('--slot', type=int, choices=range(32), metavar='0..31', required=True)
    switches = sub.add_parser('switches', help="each slot's action's switch channel (SWITCHES)")
    switches_sub = switches.add_subparsers(dest='action')
    switches_set = switches_sub.add_parser('set')
    switches_set.add_argument('pairs', nargs='+', metavar='SLOT=CH', help='e.g. 1=7 for slot 1 on CH7; CH 0 takes the switch away')
    sub.add_parser('servos', help='limp: read registers 56..70 of every servo (SERVO_INFO)')
    sub.add_parser('build', help='where the firmware came from: commit, uncommitted changes, options, input files (BUILD_INFO)')
    rx_bind = sub.add_parser('rx-bind', help='limp: put the onboard ELRS receiver into binding mode (RX_BIND)')
    rx_bind.add_argument('--timeout', type=float, default=60.0, help='seconds to wait for the transmitter to bind')
    calib = sub.add_parser('calib', help='walk-all firmware: calibrate on the board (CALIBRATE)')
    calib_sub = calib.add_subparsers(dest='action', required=True)
    show_cal = calib_sub.add_parser('show')
    which = show_cal.add_mutually_exclusive_group()
    which.add_argument('--default', action='store_true', help='the calibration compiled into the firmware')
    which.add_argument('--preview', action='store_true', help='what a capture or set-joint put there, not saved yet')
    joint_zero = calib_sub.add_parser('joint-zero')
    joint_zero.add_argument('--joints', default='all', help='all, legs, head, or servo IDs such as 30,31')
    joint_zero.add_argument('--pose', choices=CAL_POSES, default='model-zero',
                            help='model-zero: every joint at 0 (the CAD assembly pose); straight-legs: zero.py\'s')
    calib_sub.add_parser('imu-level')
    calib_sub.add_parser('imu-nose')
    set_joint = calib_sub.add_parser('set-joint')
    set_joint.add_argument('--joint', type=int, required=True, help='servo ID')
    set_joint.add_argument('--zero', type=int, required=True, help='raw counts 0..4095; the window is the firmware\'s')
    for name in ('save', 'reset'):
        p = calib_sub.add_parser(name)
        for key, _, label in CAL_KINDS:
            p.add_argument(f'--{key}', action='store_true', help=label)
    calib_sub.add_parser('cancel')
    aux = sub.add_parser('aux', help='what the GPS connector is for: audio board, computer or nothing (AUX_PORT)')
    aux_set = aux.add_subparsers(dest='action').add_parser('set')
    aux_set.add_argument('role', choices=tuple(AUX_ROLES.values()))
    aux_set.add_argument('rate', nargs='?', type=int, metavar='BAUD', help=f'a computer\'s baud rate (default {AUX_DEFAULT_BAUD})')
    sound = sub.add_parser('sound', help='the audio board on the GPS connector, when aux says it is there (SOUND)')
    sound_sub = sound.add_subparsers(dest='action', required=True)
    play = sound_sub.add_parser('play')
    play.add_argument('track', help='a number, a name from sounds/tracks.json, or a kind such as greet')
    play.add_argument('--volume', type=int, choices=range(31), metavar='0..30')
    volume = sound_sub.add_parser('volume')
    volume.add_argument('level', type=int, choices=range(31), metavar='0..30')
    sound_sub.add_parser('stop')
    sound_sub.add_parser('query')
    sound_sub.add_parser('list')
    cues = sound_sub.add_parser('cues', help='what each action sounds like')
    cues_set = cues.add_subparsers(dest='cues_action').add_parser('set')
    cues_set.add_argument('pairs', nargs='+', metavar='SLOT.MOMENT=CALLS')
    for name, p in sound_sub.choices.items():
        if name in ('list', 'cues'):
            continue
        p.add_argument('--pin', choices=('t7', 'r7'), default='t7', help='the pin that sends (default T7)')
        p.add_argument('--no-check', action='store_true', help='8-byte frames without the check bytes')
        p.add_argument('--ack', action='store_true', help='ask the board to acknowledge')
    args = parser.parse_args()
    if args.command == 'calib':
        cmd_calib(args)
        return
    if args.command == 'switches':
        cmd_switches(args)
        return
    if args.command == 'model':
        {'show': cmd_model_show, 'upload': cmd_model_upload, 'clear': cmd_model_clear}[args.action](args)
        return
    {'status': cmd_status, 'info': cmd_info, 'monitor': cmd_monitor, 'verify': cmd_verify, 'stop': cmd_stop,
     'dfu': cmd_dfu, 'servos': cmd_servos, 'build': cmd_build, 'rx-bind': cmd_rx_bind, 'sound': cmd_sound,
     'aux': cmd_aux}[args.command](args)


def cli():
    """main(), with a reply this tool cannot read said in one line and no traceback: usually a
    firmware that is not this tool's (a wrong version byte, a failure without its reason)."""
    try:
        main()
    except ProtocolError as exc:
        raise SystemExit(f'读不懂板子的回复：{exc}') from None


if __name__ == '__main__':
    cli()
