// 「通信协议」一章的图（接线、一问一答、字节条、DRIVE 的四步）、Python 示例，和正文用的几张表（命令、类别、状态、
// 谁在用舵机、停止原因）。正文在 protocolRef.ts，用 { figure } 标出图放在哪。
// 以 duck-onboard docs/protocol.md、include/bridge.h 为准；命令号、状态、停止原因、类别由 test/modules/hostProtocol.test.ts
// 拿固件的对照数据核对，图里和例子里的字节在页面上由 protocol/frame.ts 现编。

import { Op, Reply, Why } from '../../protocol/commands';
import type { Pair } from './strings';

/** 字节写成十六进制，空格隔开：`4F 58 01` */
export const hex = (bytes: ArrayLike<number>) => Array.from(bytes, (b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ');

/** 接线：主控 GPS 插座这边的脚、信号往哪走、开发板这边的脚 */
export const wires: readonly (readonly [string, 'right' | 'left' | 'none', string])[] = [
  ['T7', 'right', 'RX'],
  ['R7', 'left', 'TX'],
  ['G', 'none', 'GND'],
];

export const lineFacts = ['3.3 V', '8N1', '115200 – 1.5 Mbaud'] as const;

/** 各种开发板上的串口名：开发板、串口、说明 */
export const portRows: readonly (readonly [...Pair, string, ...Pair])[] = [
  ['Radxa', 'Radxa', '/dev/ttyS4', '', ''],
  ['树莓派', 'Raspberry Pi', '/dev/serial0', 'raspi-config 里关掉串口登录、打开串口', 'In raspi-config: serial login off, serial port on'],
  ['插主控板 USB 时', 'Via main board USB', '/dev/ttyACM0', '波特率随意，GPS 插座留给音频板', 'Any baud rate. The GPS connector stays free for the audio board'],
];

/** 一帧的各段，在 STATUS 请求（序号 1）里是第几到第几个字节；数据段在这一帧里是空的 */
export const frameExample = { opcode: Op.STATUS, seq: 1 } as const;
export const frameFields: readonly { label: Pair; at: readonly [number, number] | null }[] = [
  { label: ['帧头 O X', 'Header O X'], at: [0, 2] },
  { label: ['版本', 'Version'], at: [2, 3] },
  { label: ['命令', 'Command'], at: [3, 4] },
  { label: ['序号', 'Sequence'], at: [4, 6] },
  { label: ['长度 N', 'Length N'], at: [6, 8] },
  { label: ['数据 N 字节', 'N data bytes'], at: null },
  { label: ['CRC', 'CRC'], at: [8, 10] },
];

/** DRIVE 的例子：站起、往前 50 */
export const driveExample = [1, 0, 50, 0, 0] as const;

export const frameExamples: readonly { label: Pair; opcode: number; seq: number; data: readonly number[] }[] = [
  { label: ['STATUS 请求，序号 1', 'STATUS request, sequence 1'], opcode: Op.STATUS, seq: 1, data: [] },
  { label: ['DRIVE 请求，序号 2：站起、往前 50', 'DRIVE request, sequence 2: stand, forward 50'], opcode: Op.DRIVE, seq: 2, data: driveExample },
  { label: ['DISARM 的回复，序号 3：成功', 'DISARM reply, sequence 3: success'], opcode: Op.DISARM | 0x80, seq: 3, data: [Reply.OK] },
  {
    label: ['DRIVE 的回复，序号 4：现在不行（4）、另一个连接在当遥控器（69）', 'DRIVE reply, sequence 4: not now (4), driven elsewhere (69)'],
    opcode: Op.DRIVE | 0x80, seq: 4, data: [Reply.NOT_NOW, Why.DRIVEN_ELSEWHERE],
  },
];

/** 失败回复的样子（图里那一条） */
export const failureExample = [Reply.NOT_NOW, Why.DRIVEN_ELSEWHERE] as const;

/** 回复的第 1 个字节：编号、意思、上位机怎么办 */
export const kindRows: readonly (readonly [number, ...Pair, ...Pair])[] = [
  [Reply.BAD_FRAME, '帧坏了', 'Broken frame', '重发', 'Send it again'],
  [Reply.NO_COMMAND, '没有这条命令', 'No such command', '不用这个功能', 'Do without it'],
  [Reply.BAD_REQUEST, '请求不对', 'Bad request', '改程序', 'Fix the program'],
  [Reply.NOT_NOW, '现在不行', 'Not now', '等一会儿再发', 'Try again later'],
  [Reply.FAILED, '做了没成', 'Failed', '多半是硬件', 'Usually hardware'],
];

/** 状态：编号、意思、上不上力 */
export const stateRows: readonly (readonly [number, ...Pair, boolean])[] = [
  [0, '刚开机：等“站起”先关一次', 'Just started: waiting to see stand off once', false],
  [1, '待命', 'Idle', false],
  [2, '正在站起，约 3 秒', 'Standing up, about 3 s', true],
  [3, '走路中', 'Walking', true],
  [4, '已停止：等“站起”关一次', 'Stopped: waiting to see stand off once', false],
  [5, '做动作中', 'Performing a move', true],
  [6, '摔倒了：摆好站姿，1 秒后做起身的动作', 'Fallen: holds the stance, then gets up after 1 s', true],
  [7, '自动起身卡住，等一次重试', 'Getting up stalled, waiting for one retry', false],
];

export const ownerRows: readonly (readonly [number, ...Pair])[] = [
  [0, '没人，松力', 'Nobody, limp'],
  [1, '遥控器', 'The receiver'],
  [2, '发这条请求的连接在当遥控器（DRIVE）', 'This connection, acting as the remote (DRIVE)'],
  [3, '另一个连接在当遥控器', 'Another connection, acting as the remote'],
  [4, '发这条请求的连接在直接控制舵机（ARM）', 'This connection, driving the servos directly (ARM)'],
  [5, '另一个连接在直接控制舵机', 'Another connection, driving the servos directly'],
];

export const stopRows: readonly (readonly [number, ...Pair])[] = [
  [0, '没停过', 'Never stopped'],
  [1, '站起过程中，遥控器的 CH5 关了', 'Receiver CH5 switched off while standing up'],
  [2, '遥控器的 CH5 关了', 'Receiver CH5 switched off'],
  [3, '遥控器信号断了 1 秒', 'Receiver signal lost for 1 s'],
  [4, '倾斜超过 25°', 'Tilted beyond 25°'],
  [5, '舵机或 IMU 150 ms 没有数据', 'No servo or IMU data for 150 ms'],
  [6, '有关节远在允许范围外', 'A joint is far outside its allowed range'],
  [7, '上力时舵机总线出错', 'Servo bus error under torque'],
  [8, '有连接发了 DISARM', 'A connection sent DISARM'],
  [9, '打开站起时摇杆没回中', 'Sticks off centre when stand was switched on'],
  [10, '关节标定没载入，或者没有能用的走路模型', 'No joint calibration, or no usable walking model'],
  [11, '有连接在直接控制舵机（ARM），没站起；收下 BOOTLOADER 以后、重启之前也是它', 'A connection holds the servo lease (ARM), so it did not stand; also after BOOTLOADER was taken, until the reboot'],
  [12, '观测量或输出里出现 NaN、Inf', 'NaN or Inf in the observations or outputs'],
  [13, '动作做完还没站起来，又没有起身的动作', 'Still down after a move, with no move to get up'],
  [14, '当遥控器的连接 1 秒没发 DRIVE', 'The DRIVE connection went quiet for 1 s'],
  [15, 'DRIVE 的站起位关了', 'DRIVE switched stand off'],
  [16, '髋俯仰在允许范围外：舵机断过电，读数可能差一圈', 'Hip pitch out of range: the servo lost power and may read a full turn off'],
  [17, '髋俯仰没能带回允许范围', 'Hip pitch could not be brought back into range'],
  [18, '舵机欠压保护', 'Servo undervoltage protection'],
  [19, '自动起身卡住', 'Getting up by itself stalled'],
];

/** DRIVE 请求的 5 个字节：偏移、类型、短名、取值 */
export const driveRows: readonly (readonly [number, string, ...Pair, ...Pair])[] = [
  [0, 'u8', '开关', 'Switches', 'bit0 站起，bit1 张嘴', 'bit0 stand, bit1 mouth'],
  [1, 'u8', '动作', 'Move', '位置 1–14，0 不做', 'slot 1–14, 0 none'],
  [2, 'i8', '往前', 'Forward', '±100', '±100'],
  [3, 'i8', '往左', 'Left', '±100', '±100'],
  [4, 'i8', '转向', 'Turn', '逆时针 ±100', 'counterclockwise ±100'],
];

/** DRIVE 的四步：标题、说明 */
export const driveSteps: readonly (readonly [...Pair, ...Pair])[] = [
  ['站起 = 0', 'stand = 0', '先发一次。开机后、每次停下后、DRIVE 停发超过 1 秒后（哪个口都算）都要', 'Send once first: after power-up, after every stop, and after DRIVE has been silent for over 1 s (on any link)'],
  ['站起 = 1', 'stand = 1', '摇杆都在 ±20 以内。3 秒站起来，然后走路', 'Sticks within ±20. Stands up in 3 s, then walks'],
  ['每 0.1 秒发一次', 'Every 0.1 s', '填摇杆。0.25 秒没收到就停步、闭嘴，1 秒没收到就松力（停止原因 14）', 'Set the sticks. Stops and closes the mouth after 0.25 s without one, goes limp after 1 s (stop reason 14)'],
  ['站起 = 0', 'stand = 0', '松力（停止原因 15）', 'Goes limp (stop reason 15)'],
];

/** 图里的字和 Python 示例的说明；正文在 protocolRef.ts */
export const protocolCopy = {
  controllerSide: ['主控板 GPS 插座', 'Main board GPS connector'],
  computerSide: ['开发板串口', 'Dev board serial'],
  setup: ['先在配置器的“外接设备”页（或者用 AUX_PORT）把 GPS 插座设成“开发板”、选好波特率，重启主控板。插座的位置见', 'First set the GPS connector to Dev board on the configurator’s Peripherals page (or with AUX_PORT), pick the baud rate and restart the main board. Connector location:'],
  computer: ['开发板', 'Dev board'],
  port: ['串口', 'Port'],
  note: ['说明', 'Note'],
  host: ['上位机', 'Host'],
  controller: ['主控板', 'Main board'],
  request: ['请求 · 序号 7', 'request · seq 7'],
  reply: ['回复 · 序号 7', 'reply · seq 7'],
  frameCaption: ['STATUS 请求，序号 1：', 'STATUS request, sequence 1:'],
  success: ['成功', 'Success'],
  failure: ['失败', 'Failure'],
  content: ['内容', 'Content'],
  kind: ['类别', 'Kind'],
  reason: ['原因', 'Reason'],
  jointOrder: ['关节顺序：', 'Joint order: '],
  driveCaption: ['站起、往前 50：', 'Stand, forward 50:'],
  python: ['Python 示例', 'Python example'],
  pythonIntro: ['读 INFO、STATUS，然后站起来，4 秒后往前走，10 秒后松力。要先装 pyserial，把 Oxbot Duck 放在平地上。', 'Reads INFO and STATUS, stands up, walks forward after 4 s, goes limp after 10 s. Needs pyserial. Put Oxbot Duck on level ground.'],
} as const;

export const commandRows: readonly (readonly [number, string, ...Pair])[] = [
  [1, 'INFO', '什么固件、有哪些命令。连上以后先问它', 'Which firmware and which commands. Ask this first'],
  [2, 'STATUS', 'Oxbot Duck 现在怎么样：状态、姿态、关节', 'What Oxbot Duck is doing: state, attitude, joints'],
  [3, 'DEBUG', '走路一个周期的全部数据和开机自检', 'One whole walking cycle and the boot self-test'],
  [4, 'BUILD_INFO', '固件是从哪个提交编出来的，一段文字', 'Which commit the firmware was built from, as text'],
  [5, 'IMU', 'IMU 的原始读数', 'Raw IMU readings'],
  [6, 'RC', '遥控接收机的 16 个通道和信号', 'The receiver’s 16 channels and link quality'],
  [7, 'SERVO_INFO', '15 颗舵机的电压、温度、负载（松力时）', 'Voltage, temperature and load of the 15 servos (limp only)'],
  [8, 'BUS_DIAGNOSTICS', '舵机总线的硬件寄存器', 'Servo bus hardware registers'],
  [9, 'BUS_TRACE', '舵机总线上一次发送的波形', 'The servo bus’s last transmission, edge by edge'],
  [10, 'SWITCHES', '每个动作用遥控器的哪个开关', 'Which receiver switch triggers each move'],
  [11, 'AUX_PORT', 'GPS 插座给谁用：音频板、开发板、不用', 'What the GPS connector serves: audio board, dev board or nothing'],
  [12, 'BOOTLOADER', '重启进刷固件的模式', 'Restart into firmware update mode'],
  [13, 'DISARM', '松力，任何时候都生效', 'Go limp. Always works'],
  [14, 'RX_BIND', '接收机进对频', 'Put the receiver into binding'],
  [15, 'MODELS', '查看、上传、清空模型', 'List, upload and clear models'],
  [16, 'CALIBRATE', '关节零点和 IMU 安装角的标定', 'Joint zero and IMU mounting calibration'],
  [17, 'ARM', '拿直接写舵机的权限，2 秒', 'Take a 2-second lease to write servos directly'],
  [18, 'KEEPALIVE', '续这个权限', 'Renew that lease'],
  [19, 'DRIVE', '当遥控器：站起、走、做动作', 'Act as the remote: stand, walk, moves'],
  [20, 'EXCHANGE', '原样转发一个舵机包', 'Pass one servo packet through'],
  [21, 'SOUND', '让音频板放声音（GPS 插座设成音频板时才有）', 'Play sounds (only while the GPS connector serves the audio board)'],
];

/** 示例程序：两种语言只差注释和打印的字 */
export function pythonExample(en: boolean): string {
  const say = (zh: string, english: string) => (en ? english : zh);
  return `# pip install pyserial
import binascii, struct, time
import serial

port = serial.Serial('/dev/ttyS4', 115200, timeout=0.3)  # ${say('换成自己的串口和波特率', 'your serial device and baud rate')}
seq = 0

def crc(data):
    return binascii.crc_hqx(data, 0xFFFF)  # CRC-16/CCITT-FALSE

def ask(command, data=b''):
    """${say('发一条请求，等到它的回复，返回回复里开头的 0 之后的内容。', 'Send one request, wait for its reply, return what follows the leading 0.')}"""
    global seq
    seq = (seq + 1) & 0xFFFF
    head = b'OX' + struct.pack('<BBHH', 1, command, seq, len(data)) + data
    port.write(head + struct.pack('<H', crc(head)))
    buf = b''
    while True:
        start = buf.find(b'OX')
        if start >= 0 and len(buf) >= start + 8:
            _, _, op, s, n = struct.unpack_from('<2sBBHH', buf, start)
            frame = buf[start:start + 10 + n]
            whole = len(frame) == 10 + n
            if n > 512 or whole and crc(frame[:-2]) != int.from_bytes(frame[-2:], 'little'):
                buf = buf[start + 1:]  # ${say('不是真的帧头：往后接着找', 'not a real header: keep looking')}
                continue
            if whole:
                buf = buf[start + 10 + n:]
                if op != command | 0x80 or s != seq:
                    continue  # ${say('上一条迟到的回复：丢掉', 'a late reply to an earlier request: drop it')}
                reply = frame[8:-2]
                if reply[0] != 0:
                    raise RuntimeError(f'${say('失败：类别 {reply[0]}，原因 {reply[1]}', 'failed: kind {reply[0]}, reason {reply[1]}')}')
                return reply[1:]
        more = port.read(max(1, port.in_waiting))
        if not more:
            raise TimeoutError('${say('0.3 秒没有回复', 'no reply within 0.3 s')}')
        buf += more

info = ask(1)  # INFO
print('${say('固件', 'firmware')}', '.'.join(map(str, info[4:7])), '${say('主控板', 'main board')}', info[24:40].rstrip(b'\\0').decode())

status = ask(2)  # STATUS
print('${say('状态', 'state')}', status[1], '${say('上次停下的原因', 'last stop')}', status[2], '${say('能站起', 'ready to stand')}' if status[3] & 1 else '${say('还不能站起', 'not ready')}')

def drive(stand, forward=0, left=0, turn=0):  # ${say('DRIVE，回复是一份 STATUS', 'DRIVE; the reply is a STATUS')}
    return ask(19, struct.pack('<BBbbb', 1 if stand else 0, 0, forward, left, turn))

try:
    drive(False)  # ${say('先发一次“站起”关着的', 'stand off once first')}
    begin = time.monotonic()
    while time.monotonic() - begin < 10:  # ${say('站起来，4 秒后往前走', 'stand up, walk forward after 4 s')}
        try:
            drive(True, forward=50 if time.monotonic() - begin > 4 else 0)
        except TimeoutError:
            pass  # ${say('偶尔丢一条没关系，接着发', 'losing one now and then is fine')}
        time.sleep(0.1)
finally:
    ask(13)  # ${say('DISARM：松力', 'DISARM: go limp')}
`;
}
