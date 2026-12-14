// 「通信协议」一章的正文：主控固件和上位机之间的全部协议，三条通道、帧、回复，和每条命令的请求、回复逐字节写出来。
// 图（接线、一问一答、字节条、DRIVE 的四步）和 Python 示例的数据在 hostProtocol.ts，正文里用 { figure } 标出放在哪。
// 以对应版本的 AIO45 固件为准（include/bridge.h、src/protocol/bridge.c、host.c），字段的意思照它的 docs/protocol.md。
// 版本、固定长度的回复、原因由 test/modules/protocolRef.test.ts 拿固件的对照数据核对，偏移表由测试核对首尾相接。

import { replyName, replyOf, whyName, Why } from '../../protocol/commands';
import { commandRows, frameExamples, kindRows, ownerRows, stateRows, stopRows } from './hostProtocol';
import type { Pair } from './strings';

/** 表里的一格：字符串和数两种语言一样（编号、名字、类型），Pair 按界面语言挑 */
export type Cell = string | number | Pair;
/** 偏移表的一行：偏移（按 k 排的写成字符串）、类型（`u8`、`3 × f32`、`16 B`、`15 × 8 B`）、内容 */
export type Field = readonly [number | string, string, ...Pair];

/** 一章里的一块。文字里 `…` 包起来的画成代码 */
export type Block =
  | { readonly p: Pair }
  | { readonly ul: readonly Pair[] }
  | { readonly ol: readonly Pair[] }
  | { readonly h3: Pair }
  | { readonly table: readonly Pair[]; readonly rows: readonly (readonly Cell[])[] }
  /** 偏移、类型、内容三列的表；size 是一共多少字节（写了的，测试核对每行首尾相接、加起来正好） */
  | { readonly fields: readonly Field[]; readonly size?: number }
  /** 几帧例子：页面上由 protocol/frame.ts 现编 */
  | { readonly frames: typeof frameExamples }
  /** 一张图，页面上画（HostProtocolPage.tsx）；每张图只放一处 */
  | { readonly figure: Figure };

/** 接线、一问一答、一帧的字节条、成功和失败的回复、关节顺序、DRIVE 的字节条和四步 */
export type Figure = 'wiring' | 'turns' | 'frame' | 'reply' | 'joints' | 'drive';

export interface Part {
  readonly title: Pair;
  readonly blocks: readonly Block[];
}

export interface Command {
  readonly op: number;
  /** 这条命令的版本，就是 INFO 命令表里它那一格 */
  readonly version: number;
  /** 回复的内容固定是多少字节（开头的 0 之后）；长度不固定的不写 */
  readonly reply?: number;
  /** 页面上一打开就展开：让 Oxbot Duck 走起来用的四条（INFO、STATUS、DRIVE、DISARM） */
  readonly open?: true;
  readonly blocks: readonly Block[];
}

const H = {
  offset: ['偏移', 'Offset'],
  value: ['值', 'Value'],
  meaning: ['意思', 'Meaning'],
  bit: ['位', 'Bit'],
  code: ['码', 'Code'],
  name: ['名字', 'Name'],
  kind: ['类别', 'Kind'],
  todo: ['怎么办', 'What to do'],
  version: ['版本', 'Version'],
  does: ['做什么', 'What it does'],
  step: ['子命令', 'Step'],
  args: ['后面跟', 'Followed by'],
  reason: ['原因', 'Reason'],
  when: ['什么时候', 'When'],
  servos: ['舵机', 'Servos'],
  address: ['地址', 'Address'],
  content: ['内容', 'Content'],
  rule: ['规矩', 'Rule'],
  use: ['用途', 'Use'],
  number: ['编号', 'No.'],
  has: ['这时有什么', 'What it enables'],
  length: ['长度', 'Length'],
  instruction: ['指令', 'Instruction'],
  command: ['命令', 'Command'],
} as const satisfies Record<string, Pair>;

export const refCopy = {
  intro: [
    '接在 Oxbot Duck 上的开发板（RK、树莓派……）、电脑、手机经串口、USB、蓝牙和主控板一问一答，三条通道跑的是同一套协议。这一章把它全写出来：通道、帧、回复，和每条命令的请求、回复。多字节整数都是小端，浮点是 IEEE 754 单精度。',
    'A dev board on Oxbot Duck (Rockchip, Raspberry Pi, …), a computer or a phone talks to the main board over serial, USB or Bluetooth, one request and one reply at a time; all three links carry the same protocol. This chapter covers all of it: the links, the frame, replies, and every command’s request and reply. Multi-byte integers are little-endian; floats are IEEE 754 single precision.',
  ],
  commands: ['各条命令', 'Each command'],
  commandsIntro: [
    '没写请求的，请求都不带数据，带了回 `BAD_REQUEST` / `MALFORMED`。偏移从回复内容的开头算，也就是开头那个 0 之后。失败的回复都是类别、原因两个字节，下面只写原因。让 Oxbot Duck 走起来用的四条是展开的。',
    'Where no request is given, the request is empty; data in it gets `BAD_REQUEST` / `MALFORMED`. Offsets count from the start of the reply content, after the leading 0. Every failure reply is two bytes, kind and reason; below only the reason is named. The four commands that get Oxbot Duck walking are open.',
  ],
  offset: ['偏移', 'Offset'],
  example: ['例子', 'Example'],
  bytes: ['字节', 'Bytes'],
  type: ['类型', 'Type'],
  content: ['内容', 'Content'],
} as const satisfies Record<string, Pair>;

/** 全协议一张原因表：编号、意思。类别由编号的段定（protocol/commands.ts 的 replyOf） */
export const reasonText: readonly (readonly [number, ...Pair])[] = [
  [Why.FRAME, '帧坏了：协议版本不是 1、数据长度超过 512，或者 CRC 不对。重发', 'A broken frame: protocol version not 1, more than 512 data bytes, or a bad CRC. Send it again'],
  [Why.ABSENT, '这块主控板现在没有这条命令：没有这个编号，或者它要的部件不在（SOUND 要 GPS 插座设成音频板，RX_BIND 要有接收机）。INFO 的命令表说了哪些有', 'This main board does not have the command now: no such number, or the part it needs is missing (SOUND needs the GPS connector set to the audio board, RX_BIND a receiver). INFO’s command table says which exist'],
  [Why.MALFORMED, '请求的格式不对：长度、不认识的子命令、舵机包的格式指令或 ID、要的舵机回包一帧放不下。上位机和固件多半不是一套', 'A request this firmware does not take: its length, an unknown sub-command, a servo packet’s format, instruction or ID, more servo replies than one frame holds. Host and firmware probably do not match'],
  [Why.VALUE, '主控板不收这个值：超出范围、标志位不认识、确认词不对、没有这个位置（超出了芯片）、写舵机不在允许的清单里，或者目标位置在标定窗口外', 'A value the main board does not take: out of range, an unknown flag bit, a wrong confirmation word, a slot beyond the chip, a servo write not on the allowed list, or a target outside the calibrated window'],
  [Why.ORDER, '步骤顺序不对：没 BEGIN 就 WRITE、页的偏移不按顺序；标定没采样（预览里没有）就保存', 'Steps out of order: WRITE without BEGIN, pages out of sequence; a calibration saved before it was captured (no preview)'],
  [Why.MODEL_FILE, '这个文件放不进来：不是模型文件、文件头没通过检查，或者比一个位置、缓冲区大', 'This file cannot go in: not a model file, a header that fails the checks, or larger than a slot or the buffer'],
  [Why.MODEL_KIND, '这个位置不收这种模型：位置 0 只收走路模型，别的只收动作', 'This slot does not take this kind of model: slot 0 takes only the walking model, the others only moves'],
  [Why.WALKING, 'Oxbot Duck 上着力：走路状态机占着舵机', 'Oxbot Duck is under torque: the walking state machine holds the servos'],
  [Why.LEASED, '有连接持有舵机的租约（ARM 着）', 'A connection holds the servo lease (ARM)'],
  [Why.NOT_ARMED, '这个连接没有租约，要先 ARM', 'This connection holds no lease. ARM first'],
  [Why.FLASH_BUSY, '存储芯片在忙：在擦上传的位置，或者后台在读模型', 'Storage chip busy: erasing an upload slot, or loading a model in the background'],
  [Why.SAMPLING, '标定正在采样', 'A calibration capture is running'],
  [Why.DRIVEN_ELSEWHERE, '另一个连接正在当遥控器', 'Another connection is acting as the remote'],
  [Why.SOUND_FULL, '音频板的发送队列满了', 'The audio board’s send queue is full'],
  [Why.INTERNAL, '固件自己对不上（不该出现）', 'Firmware inconsistency (should never happen)'],
  [Why.LINK_RESET, '处理请求的过程中这个连接复位了', 'The link reset while the request was handled'],
  [Why.SERVO_SILENT, '舵机一个字节都没回', 'The servo returned nothing'],
  [Why.SERVO_BUS, '舵机总线出错：发不出去，或者收的时候出错。多半是舵机没上电', 'Servo bus error while sending or receiving. Most likely the servos have no power'],
  [Why.SERVO_REPLY, '舵机的回包不对：不完整、不是要的那个，或者回得比放得下的多。多半是接了两颗同编号的舵机', 'A wrong servo reply: incomplete, not the one asked for, or more than fits. Most likely two servos share an ID'],
  [Why.RECEIVER_SEND, '给接收机的命令没发出去', 'The receiver command could not be sent'],
  [Why.FLASH, '存储芯片出错：没找到芯片、读写出错、一直忙超时，或者写进去读回来不一样', 'Storage chip error: no chip found, a read or write error, stuck busy, or read-back differs from what was written'],
  [Why.CAPTURE_TORQUE, '标定采样中 Oxbot Duck 上力了，或者有连接 ARM 了，这次作废', 'Torque came on, or a connection ARMed, during the capture. Discarded'],
  [Why.CAPTURE_NO_REPLY, '标定采样：读不到 15 个关节，比如舵机没上电', 'Capture: the 15 joints could not be read, e.g. servos unpowered'],
  [Why.JOINT_MOVED, '标定采样：有选中的关节 20 次读数的散布超过 12 个计数', 'Capture: a chosen joint spread more than 12 counts over 20 readings'],
  [Why.JOINT_BAD, '标定采样：算出的零点或窗口不合理，看报告里每个关节的标志', 'Capture: a computed zero or window is unreasonable. See each joint’s flags in the report'],
  [Why.IMU_UNUSABLE, '标定采样：IMU 读不了，没就绪或者超过 50 ms 没有新数据', 'Capture: IMU unusable, not ready or no new data for 50 ms'],
  [Why.IMU_TOO_FEW, '标定采样：IMU 样本不到 250 个', 'Capture: fewer than 250 IMU samples'],
  [Why.NOT_GRAVITY, '标定采样：加速度模长不在 0.85–1.15 g', 'Capture: acceleration magnitude outside 0.85–1.15 g'],
  [Why.BODY_MOVED, '标定采样：机身动了或者在抖', 'Capture: the body moved or shook'],
  [Why.ROTATING, '标定采样：角速度太大或者不稳', 'Capture: angular rate too high or unsteady'],
  [Why.TILT, '标定采样：低头角度不在 10–50°', 'Capture: nose-down angle outside 10–50°'],
  [Why.GYRO_DIFFERS, '标定采样：放平和低头两次的陀螺仪平均值相差超过 0.35 dps', 'Capture: the level and nose-down gyro averages differ by more than 0.35 dps'],
  [Why.BAD_ROTATION, '标定采样：算出的旋转矩阵没通过检查', 'Capture: the computed rotation fails its checks'],
  [Why.CANCELLED, '标定采样被取消', 'Capture cancelled'],
];

/**
 * 现在的固件 INFO 命令表的样子：第 n 格是命令 n 的版本（0 号没有命令）。命令表那一节和每条命令的一节共用。
 * 命令号在这一章直接写数：protocol/commands.ts 的 Op 只列配置器会发的命令，这一章只是把它们写出来
 */
const versions = [0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1] as const; // 第一个版本发出去以前都是 1
const version = (op: number): number => versions[op] ?? 0;

const torque = (on: boolean): Pair => (on ? ['上力', 'Torque on'] : ['松力', 'Limp']);

export const parts: readonly Part[] = [
  {
    title: ['三条通道', 'Three links'],
    blocks: [
      { p: ['三条通道跑同一种帧、同一套命令，能用的命令也完全一样，不同的只有物理层。', 'All three links carry the same frame and the same commands, with the same commands available. Only the physical layer differs.'] },
      {
        table: [['', ''], ['USB', 'USB'], ['蓝牙', 'Bluetooth'], ['串口（GPS 插座）', 'Serial (GPS connector)']],
        rows: [
          [['对端', 'Peer'], ['电脑', 'Computer'], ['手机、电脑上的浏览器', 'Phone, or a browser on a computer'], ['接在 Oxbot Duck 上的开发板', 'A dev board on Oxbot Duck']],
          [['物理层', 'Physical'], ['USB 全速，CDC ACM 虚拟串口', 'USB full speed, CDC ACM virtual serial port'], ['板上蓝牙芯片的 BLE 透传', 'BLE pass-through on the onboard Bluetooth chip'], ['UART7，3.3 V，8N1，没有流控', 'UART7, 3.3 V, 8N1, no flow control']],
          [['速率', 'Speed'], ['不用设，主机设的波特率不起作用', 'Nothing to set; the host’s baud rate is ignored'], ['芯片和主控板之间 115200', '115200 between the chip and the main board'], ['115200–1500000，在 AUX_PORT 里选', '115200–1500000, chosen with AUX_PORT']],
          [['主控板上的收发队列', 'Main board queues'], ['各 4 KB', '4 KB each way'], ['各 1 KB', '1 KB each way'], ['各 4 KB', '4 KB each way']],
        ],
      },
      { ul: [
        ['三个口互不影响：一个口出错、断开，不影响另外两个。', 'The three links are independent: an error or disconnect on one leaves the others alone.'],
        ['刷固件不走这个协议：BOOTLOADER 让主控板重启进 AT32 的 ROM DFU（USB `2E3C:DF11`），再用 DFU 写。', 'Firmware updates do not use this protocol: BOOTLOADER restarts the main board into the AT32 ROM DFU (USB `2E3C:DF11`), which then takes the image.'],
        ['舵机总线（半双工，1 Mbaud，飞特协议）、接收机（CRSF）、音频板（9600）也是主控板上的串口，不属于这个协议；舵机包可以经 EXCHANGE 转发。', 'The servo bus (half duplex, 1 Mbaud, Feetech protocol), the receiver (CRSF) and the audio board (9600) are other UARTs outside this protocol. Servo packets can be passed through with EXCHANGE.'],
      ] },
      { h3: ['USB', 'USB'] },
      { ul: [
        ['设备编号 `2E3C:5740`（雅特力的标准虚拟串口），产品名 `Oxbot Duck`，序列号是芯片 ID 的 24 位十六进制，和 INFO 偏移 12 的一样。', 'Device ID `2E3C:5740` (Artery’s standard virtual serial port), product name `Oxbot Duck`, serial number the chip ID as 24 hex digits, the same as INFO offset 12.'],
        ['同一块主控板刷 Betaflight 时也是这个编号：连上以后发 INFO，有回答才是 Oxbot Duck。', 'A main board running Betaflight has the same ID: send INFO after connecting; only Oxbot Duck firmware answers.'],
        ['波特率、数据位这些设置主控板收下但不用，也不要求主机拉高 DTR。', 'The main board accepts and ignores baud rate and line settings, and does not need DTR.'],
        ['会话复位：USB 复位、断开、挂起，或者 DTR 从 1 变 0（主机关了串口）时，这个口排队的字节和收了一半的帧都丢掉，这个口的租约结束；经这个口发 DRIVE 控制着的，按断线处理。', 'Session reset: on USB reset, disconnect or suspend, or when DTR drops (the host closed the port), queued bytes and half-received frames on this link are dropped and its lease ends. If Oxbot Duck is driven over it by DRIVE, this counts as a lost link.'],
        ['一个串口同一时间只能有一个程序打开。', 'Only one program can have the serial port open at a time.'],
      ] },
      { h3: ['蓝牙', 'Bluetooth'] },
      { ul: [
        ['板上蓝牙芯片接主控板的 USART1，对两边都是透明串口：手机写的字节原样到主控板，主控板发的字节原样到手机。', 'The onboard Bluetooth chip sits on the main board’s USART1 and is a transparent serial link both ways: bytes the phone writes reach the main board unchanged, and the reverse.'],
        ['名字 `Oxbot Duck`。广播里只有名字，没有服务 UUID，要按名字找。', 'Name `Oxbot Duck`. The advertisement carries only the name, no service UUID, so scan by name.'],
        ['GATT：服务 `0xABF0`；特征 `0xABF1` 写（手机 → 主控板）；特征 `0xABF2` 通知（主控板 → 手机）。`0xABF3`、`0xABF4` 是蓝牙芯片自己的命令，不是这个协议。', 'GATT: service `0xABF0`; characteristic `0xABF1` write (phone → main board); `0xABF2` notify (main board → phone). `0xABF3` and `0xABF4` are the Bluetooth chip’s own commands, not this protocol.'],
        ['两个方向都可能被切开，两边都按字节流拼帧：超过约 120 字节的回复分几个通知收到；每次写不超过 20 字节最稳（BLE 默认 MTU 放得下的最多）。', 'Both directions may be split, so both ends reassemble frames from the byte stream. Replies over about 120 bytes arrive in several notifications; writes of at most 20 bytes (the default BLE MTU) are safest.'],
        ['发送队列的空位不到一帧最长的 522 字节时，主控板不读手机发来的字节。', 'While its send queue has less than 522 bytes (the longest frame) free, the main board stops reading what the phone sends.'],
        ['115200 下一个字节约 87 µs：STATUS 的回复一帧 111 字节，约 10 ms 发完；DEBUG 的 491 字节要约 43 ms。', 'At 115200 a byte takes about 87 µs: a STATUS reply frame (111 bytes) takes about 10 ms, a DEBUG one (491 bytes) about 43 ms.'],
        ['帧错误、噪声、溢出、接收队列满：只复位这个口，规则同 USB 的会话复位。', 'Framing errors, noise, overruns or a full receive queue reset only this link, as for a USB session reset.'],
      ] },
      { h3: ['串口（GPS 插座）', 'Serial (GPS connector)'] },
      { figure: 'wiring' },
      { ul: [
        ['T7 是 PB4，R7 是 PB3。3.3 V，不经电平转换。', 'T7 is PB4 and R7 is PB3. 3.3 V, no level shifting.'],
        ['GPS 插座设成音频板（默认）或者不用时，这个口不收也不发。改了重启才生效。', 'With the GPS connector set to the audio board (the default) or to nothing, the port neither sends nor receives. Changes take effect after a restart.'],
        ['两边的波特率要一样。设错了，用 USB 或蓝牙改回来。', 'Both ends must use the same baud rate. If it is set wrong, fix it over USB or Bluetooth.'],
        ['出错时的复位规则同蓝牙口。开发板那边忙的时候可能丢字节，上位机要能接受偶尔超时。', 'Errors reset the link as on Bluetooth. A busy dev board may drop bytes, so expect an occasional timeout.'],
      ] },
    ],
  },
  {
    title: ['一问一答', 'Request and reply'],
    blocks: [
      { figure: 'turns' },
      { ul: [
        ['主控板只回复，从不主动发帧。', 'The main board only replies and never sends a frame first.'],
        ['一次只发一条，等到回复再发下一条，用序号对上回复；序号不对的回复丢掉。', 'One request at a time: wait for its reply, matched by sequence, and drop replies with the wrong sequence.'],
        ['一般等 0.3 秒就够；MODELS 等 2 秒（COMMIT 要 0.1–0.3 秒才回，CLEAR 最多 0.4 秒）。', 'Waiting 0.3 s is usually enough; allow 2 s for MODELS (COMMIT takes 0.1–0.3 s, CLEAR up to 0.4 s).'],
        ['没等到回复：读的命令和 DRIVE 可以重发；会写舵机或者改设置的不要自动重发，不知道做没做。', 'No reply: reads and DRIVE may be resent; never resend a request that writes servos or settings automatically, as it may already have taken effect.'],
      ] },
    ],
  },
  {
    title: ['帧', 'Frame'],
    blocks: [
      { figure: 'frame' },
      { fields: [
        [0, '2 B', '帧头 `O` `X`（0x4F 0x58）', 'Header `O` `X` (0x4F 0x58)'],
        [2, 'u8', '协议版本，1', 'Protocol version, 1'],
        [3, 'u8', '命令号；回复是请求的命令号加 0x80（`02` → `82`）', 'Command; a reply carries the request’s command plus 0x80 (`02` → `82`)'],
        [4, 'u16', '序号，主控板原样带回，不检查。序号 1 写成 `01 00`', 'Sequence, echoed unchecked. Sequence 1 is `01 00`'],
        [6, 'u16', '数据长度 N，最多 512', 'Data length N, at most 512'],
        [8, 'N B', '数据', 'Data'],
        ['8 + N', 'u16', 'CRC-16/CCITT-FALSE，算前 8 + N 个字节：初值 0xFFFF，多项式 0x1021，不反射，最后不异或（`123456789` 算出 0x29B1）。Python 里是 `binascii.crc_hqx(这些字节, 0xFFFF)`', 'CRC-16/CCITT-FALSE over the first 8 + N bytes: initial 0xFFFF, polynomial 0x1021, no reflection, no final XOR (`123456789` gives 0x29B1). In Python, `binascii.crc_hqx(those bytes, 0xFFFF)`'],
      ] },
      { h3: ['例子', 'Examples'] },
      { frames: frameExamples },
      { h3: ['主控板怎么收', 'How the main board receives'] },
      { ul: [
        ['帧头之前的字节直接丢掉，不回复。', 'Bytes before a header are dropped without a reply.'],
        ['收满 8 字节后，版本不是 1 或者长度超过 512：回 `BAD_FRAME` / `FRAME`（命令号和序号取自这 8 个字节），丢掉 1 个字节重新找帧头。', 'Once 8 bytes are in, a version other than 1 or a length over 512 gets `BAD_FRAME` / `FRAME` (command and sequence taken from those 8 bytes); one byte is dropped and the search for a header resumes.'],
        ['CRC 不对：同样回 `BAD_FRAME` / `FRAME`，丢掉 1 个字节重新找。', 'A bad CRC gets `BAD_FRAME` / `FRAME` too; one byte is dropped and the search resumes.'],
        ['一帧没收完、250 ms 没有新字节：丢掉这半帧，不回复。', 'A frame left incomplete for 250 ms is dropped without a reply.'],
        ['命令号最高位是 1 的帧（回复的样子）不处理、不回：对端把收到的字节原样送回来时，两边不会一直互发。所以命令号只有 0–127。', 'Frames whose command has the top bit set (reply-shaped) are ignored, so an echoing peer cannot start a loop. Commands are therefore 0–127.'],
        ['别的 CRC 对的帧都回一帧，按收到的顺序处理。', 'Every other frame with a good CRC gets one reply, in the order received.'],
      ] },
    ],
  },
  {
    title: ['回复：成功和失败', 'Replies: success and failure'],
    blocks: [
      { figure: 'reply' },
      { ul: [
        ['成功：数据的第 1 个字节是 0，后面才是内容，所以内容最多 511 字节，一帧最长 522 字节。', 'Success: the first data byte is 0, followed by the content, so content is at most 511 bytes and a frame at most 522.'],
        ['失败：固定两个字节，类别、原因，后面不带内容。回了 0 就是真成功。', 'Failure: exactly two bytes, kind and reason, with no content. A 0 always means real success.'],
        ['唯一的例外是 EXCHANGE：失败时把已经收到的舵机字节接在这两个字节后面（最多 510 字节）。', 'The one exception is EXCHANGE: on failure the servo bytes already received follow those two (up to 510).'],
      ] },
      { p: ['类别回答“上位机该怎么办”，原因回答“为什么”。', 'The kind says what the host should do; the reason says why.'] },
      { table: [H.code, H.kind, H.meaning, H.todo], rows: kindRows.map(([code, zh, en, zhTodo, enTodo]) => [code, replyName(code), [zh, en], [zhTodo, enTodo]]) },
      { p: ['原因是全协议一张表，编号不重复，按类别分段：只看原因也知道是哪一类。每一段从固定的起点开始，段里连着编，后面空着的编号留给以后。不认识的原因（固件比上位机新）按类别处理。', 'Reasons form one table for the whole protocol, numbered without reuse and banded by kind, so a reason alone tells its kind. Each band starts at a fixed number and is numbered without gaps; the numbers after it are kept for later. Treat an unknown reason (newer firmware) by its kind.'] },
      { p: ['一个原因只在上位机或者用户要做不同的事时才单列。细节在别处：舵机总线卡在哪一步看 BUS_DIAGNOSTICS，存储芯片在不在看 MODELS 回复里的芯片 ID，板上是哪个固件看 INFO。', 'A reason gets its own number only when the host or the user does something different for it. The details are elsewhere: where the servo bus stopped is in BUS_DIAGNOSTICS, whether the storage chip is there in the chip ID of a MODELS reply, which firmware runs in INFO.'] },
      { table: [H.code, H.reason, H.kind, H.meaning], rows: reasonText.map(([why, zh, en]) => [why, whyName(why), replyName(replyOf(why)), [zh, en]]) },
    ],
  },
  {
    title: ['命令', 'Command list'],
    blocks: [
      { p: ['命令号 1–21，没有洞。三个口能用的命令完全一样。', 'Commands are numbered 1–21 without gaps, and all three links offer the same ones.'] },
      { table: [H.number, H.name, H.version, H.does], rows: commandRows.map(([op, name, zh, en]) => [op, name, version(op), [zh, en]]) },
      { ul: [
        ['让 Oxbot Duck 走起来只要四条：连上先发 INFO，一直读 STATUS，用 DRIVE 当遥控器，程序退出前发 DISARM 松力。', 'Four commands get Oxbot Duck walking: INFO first after connecting, STATUS polled throughout, DRIVE to act as the remote, and DISARM to go limp before your program exits.'],
        ['有没有哪条命令、是第几版，看 INFO 的命令表，不用发了再看回不回 `NO_COMMAND`。现在可能没有的只有两条：SOUND（GPS 插座没设成音频板）、RX_BIND（板上没有接收机）。', 'Learn which commands exist, and their versions, from INFO’s command table rather than probing for `NO_COMMAND`. Only two may be absent today: SOUND (GPS connector not set to the audio board) and RX_BIND (no receiver on the main board).'],
        ['能不能执行只看 Oxbot Duck 的状态（下面“谁在动舵机”），不看是哪个口发的。', 'Whether a command runs depends only on Oxbot Duck’s state (see "Who has the servos"), never on the link it came from.'],
        ['主控板收到一帧后按这个顺序查：这个口刚才复位过（`LINK_RESET`）→ 是 DISARM 就在这里整个做完、回复（长度不对也照样停）→ 没有这条命令（`NO_COMMAND`）→ 固定长度的请求长度不对（`MALFORMED`）→ 现在行不行（`WALKING`、`LEASED`）→ 命令自己的检查。所以请求有错、Oxbot Duck 又正好在忙时，长度不对回 `MALFORMED`，别的错回 `WALKING` 或 `LEASED`。', 'The main board checks a frame in this order: the link just reset (`LINK_RESET`) → DISARM is carried out in full and answered here (a wrong length stops all the same) → no such command (`NO_COMMAND`) → wrong length for a fixed-length request (`MALFORMED`) → not possible now (`WALKING`, `LEASED`) → the command’s own checks. So a bad request while Oxbot Duck is busy gets `MALFORMED` for a wrong length and `WALKING` or `LEASED` for anything else.'],
      ] },
      { h3: ['编号和版本', 'Numbers and versions'] },
      { ul: [
        ['INFO 是 1、BOOTLOADER 是 12，永远不变：上位机认得出任何一版固件，也能让它进 DFU 重刷。', 'INFO is 1 and BOOTLOADER is 12, forever: a host can recognise any firmware and put it into DFU to reflash.'],
        ['每条命令有自己的版本。回复开头带版本字节的，那个字节就是这个版本。回复的格式或者值的意思变了，版本加一。', 'Each command has its own version. Replies that start with a version byte carry exactly that number. A change in a reply’s format or meaning bumps the version.'],
      ] },
      { h3: ['慢的事：进度', 'Slow work: progress'] },
      { p: ['有两件事是主控板回了“开始了”以后自己在后面做的：装模型时擦存储芯片（MODELS 的 BEGIN，约 1 秒），标定采样（CALIBRATE 的子命令 1、2、3，约 1 秒或 10 秒）。这两条命令的回复开头是同一块 12 字节的进度：', 'Two jobs carry on after the main board has replied "started": erasing the storage chip for a model upload (MODELS BEGIN, about 1 s) and calibration captures (CALIBRATE steps 1, 2 and 3, about 1 s or 10 s). Both commands’ replies start with the same 12-byte progress block:'] },
      { fields: [
        [0, 'u8', '版本（这条命令自己的）', 'Version (the command’s own)'],
        [1, 'u8', '0 没有，1 进行中，2 完成，3 失败', '0 none, 1 running, 2 done, 3 failed'],
        [2, 'u8', '失败的原因；不是失败时 0', 'Failure reason; 0 unless failed'],
        [3, 'u8', '是哪一件：MODELS 是在装的位置；CALIBRATE 是 1 关节、2 IMU 放平、3 IMU 低头', 'Which job: for MODELS the slot being installed; for CALIBRATE 1 joints, 2 IMU level, 3 IMU nose-down'],
        [4, 'u32', '做了多少：MODELS 擦完的字节；CALIBRATE 过了多少 ms', 'Done so far: bytes erased for MODELS, ms elapsed for CALIBRATE'],
        [8, 'u32', '一共多少：MODELS 要擦的字节；CALIBRATE 一共多少 ms（关节 950，IMU 10000）', 'Total: bytes to erase for MODELS, total ms for CALIBRATE (950 joints, 10000 IMU)'],
      ], size: 12 },
      { p: ['等它做完：隔 0.1–0.2 秒再读（MODELS 的 READ、CALIBRATE 的“读 3”），直到偏移 1 不是 1；是 3 就按偏移 2 的原因报。写页、核对模型、保存标定是发了就回成功或失败的，不在进度里。', 'To wait, read again every 0.1–0.2 s (MODELS READ, CALIBRATE "read 3") until offset 1 is no longer 1; if it is 3, report the reason at offset 2. Writing pages, committing a model and saving calibration answer success or failure directly and do not use progress.'] },
    ],
  },
  {
    title: ['谁在动舵机', 'Who has the servos'],
    blocks: [
      { p: ['舵机总线同一时间只归一方，很多 `NOT_NOW` 都从这里来。', 'The servo bus belongs to one party at a time; many `NOT_NOW` replies come from this.'] },
      {
        table: [['占用', 'Holder'], ['怎么开始', 'Starts'], ['怎么结束', 'Ends'], ['怎么看', 'Shown by']],
        rows: [
          [
            ['走路状态机', 'Walking state machine'], ['遥控器 CH5，或者 DRIVE 的站起位', 'Receiver CH5, or DRIVE’s stand bit'],
            ['开关关、断线、倾斜等（STATUS 的停止原因），或者任何口的 DISARM', 'Switch off, lost link, tilt and so on (STATUS stop reasons), or DISARM from any link'],
            ['STATUS 偏移 4 是 1、2、3；状态是 2、3、5、6、7', 'STATUS offset 4 is 1, 2 or 3; state 2, 3, 5, 6 or 7'],
          ],
          [
            ['主机租约', 'Host lease'], ['ARM。同一时间只有一个口能拿', 'ARM. One link at a time'],
            ['2 秒没续、EXCHANGE 失败、回复发不出去、这个口复位、任何口的 DISARM。结束时广播断力', 'Not renewed for 2 s, a failed EXCHANGE, an undeliverable reply, a link reset, or DISARM from any link. Ending it broadcasts torque off'],
            ['STATUS 偏移 4 是 4 或 5', 'STATUS offset 4 is 4 or 5'],
          ],
        ],
      },
      { p: ['别的状态（0 开机、1 待命、4 已停止）是松力。有口持有租约时，遥控器拨 CH5 不会站起（停止原因 11）。什么时候回 `NOT_NOW`、原因是哪个（几种同时成立时回靠左的那个）：', 'The other states (0 starting, 1 idle, 4 stopped) are limp. While a link holds the lease, receiver CH5 does not stand Oxbot Duck up (stop reason 11). When `NOT_NOW` comes back, and with which reason (the leftmost when several apply):'] },
      {
        table: [H.command, ['走路状态机占着', 'Walking'], ['有口持有租约', 'Lease held'], ['存储芯片正忙', 'Storage chip busy']],
        rows: [
          [['EXCHANGE、ARM、KEEPALIVE', 'EXCHANGE, ARM, KEEPALIVE'], '`WALKING`', ['别的口持有时 `LEASED`', '`LEASED` if another link holds it'], '—'],
          [['BOOTLOADER、SERVO_INFO、RX_BIND', 'BOOTLOADER, SERVO_INFO, RX_BIND'], '`WALKING`', ['`LEASED`，这个口自己持有也算', '`LEASED`, even if this link holds it'], '—'],
          [['CALIBRATE 的采样、设关节', 'CALIBRATE capture, set joint'], '`WALKING`', ['`LEASED`，同上', '`LEASED`, as above'], '—'],
          [['CALIBRATE 的保存、恢复出厂', 'CALIBRATE save, factory reset'], '`WALKING`', ['`LEASED`，同上', '`LEASED`, as above'], '`FLASH_BUSY`'],
          [['MODELS 的 BEGIN、WRITE、COMMIT、CLEAR', 'MODELS BEGIN, WRITE, COMMIT, CLEAR'], '`WALKING`', '—', '`FLASH_BUSY`'],
          [['SWITCHES、AUX_PORT 的保存，SOUND 的 `01`、`03`、`05`', 'SWITCHES and AUX_PORT saves, SOUND `01`, `03`, `05`'], '`WALKING`', '—', '`FLASH_BUSY`'],
        ],
      },
      { ul: [
        ['存储芯片正忙：正在擦上传的模型位置，或者后台正在把走路模型读回 SRAM（只在松力时）。', 'Storage chip busy means erasing an upload slot, or reloading the walking model into SRAM in the background (only while limp).'],
        ['别的 `NOT_NOW`：要写舵机但这个口没有租约（`NOT_ARMED`）；有标定采样在进行（`SAMPLING`）；音频板的发送队列放不下（`SOUND_FULL`）；另一个连接 1 秒内发过 DRIVE（`DRIVEN_ELSEWHERE`）。设置的保存次数不限。', 'Other `NOT_NOW` reasons: a servo write without the lease (`NOT_ARMED`); a calibration capture running (`SAMPLING`); the audio board’s queue full (`SOUND_FULL`); another connection sent DRIVE within 1 s (`DRIVEN_ELSEWHERE`). Settings can be saved any number of times.'],
        ['只读的命令任何时候都能用：INFO、STATUS、DEBUG、BUILD_INFO、IMU、RC、BUS_DIAGNOSTICS、BUS_TRACE，MODELS 的 READ，SWITCHES、AUX_PORT 不带数据的读，CALIBRATE 的读。', 'Reads work at any time: INFO, STATUS, DEBUG, BUILD_INFO, IMU, RC, BUS_DIAGNOSTICS, BUS_TRACE, MODELS READ, SWITCHES and AUX_PORT reads, and CALIBRATE reads.'],
      ] },
    ],
  },
];

export const commands: readonly Command[] = [
  {
    op: 1, version: version(1), reply: 62, open: true,
    blocks: [
      { p: ['什么固件、哪一台 Oxbot Duck、有哪些命令、这次为什么开机。连上以后先发它。里面的东西这次开机里都不变，三个口读到的逐字节相同；Oxbot Duck 现在怎么样读 STATUS。回复 62 字节：40 字节的头，后面是 22 格的命令表。', 'Which firmware, which Oxbot Duck, which commands, and why it last booted. Send it first. Nothing in it changes during a boot, and all three links read the same bytes; for Oxbot Duck’s current condition read STATUS. The reply is 62 bytes: a 40-byte head and a 22-entry command table.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '头的长度 H，现在 40。命令表从偏移 H 开始', 'Head length H, now 40. The command table starts at offset H'],
        [2, 'u8', '命令表有几格 N，现在 22（命令 0–21）', 'Number of table entries N, now 22 (commands 0–21)'],
        [3, 'u8', '这次开机的复位标志：bit2 复位脚（多数内部复位也带上），bit3 上电或电压过低，bit4 固件自己复位（进 DFU、刷完固件），bit5 看门狗（主循环卡住约 0.5 秒），bit6 窗口看门狗，bit7 低功耗；bit0、bit1 是 0。主要原因看置位的最高一位', 'Reset flags for this boot: bit2 reset pin (most internal resets set it too), bit3 power-on or brown-out, bit4 software reset (DFU, after flashing), bit5 watchdog (main loop stuck about 0.5 s), bit6 window watchdog, bit7 low power; bit0 and bit1 are 0. The highest bit set is the main cause'],
        [4, '3 × u8', '固件版本的三段数字：0.1.0 就是 0、1、0', 'Firmware version, three numbers: 0.1.0 is 0, 1, 0'],
        [7, 'u8', 'bit0 开发版（不是从打了版本 tag 的干净提交编的），bit1 编的时候有没提交的改动；别的位是 0', 'bit0 development build (not from a clean, version-tagged commit), bit1 built with uncommitted changes; other bits 0'],
        [8, '4 B', '编出这份固件的 git 提交号的前 4 个字节：`bb0d6f16…` 就是 `BB 0D 6F 16`；不是从 git 编的是 4 个 0', 'First 4 bytes of the git commit it was built from: `bb0d6f16…` is `BB 0D 6F 16`; four zeros when not built from git'],
        [12, '12 B', '芯片的 96 位唯一 ID。按顺序写成十六进制，就是 USB 的序列号', 'The chip’s 96-bit unique ID. In hex, in order, it is the USB serial number'],
        [24, '16 B', '主控板的名字，ASCII，后面补 0（至少一个）：现在是 `flow-aio45`', 'Main board name, ASCII, zero-padded (at least one zero): now `flow-aio45`'],
        [40, '22 × u8', '命令表：第 n 格是命令 n 的版本；0 是这块主控板现在没有这条命令', 'Command table: entry n is command n’s version; 0 means this main board lacks it now'],
      ], size: 62 },
      { ul: [
        ['第 n 格是 0，或者 n 超出了表：发了回 `NO_COMMAND`，不管请求里带什么。现在会是 0 的：0（没有这个编号）、GPS 插座没设成音频板时的 SOUND、没有接收机的主控板的 RX_BIND。', 'If entry n is 0 or n is beyond the table, sending it gets `NO_COMMAND`, whatever the request. Entries that can be 0 today: 0 (no such number), SOUND unless the GPS connector serves the audio board, RX_BIND on a main board without a receiver.'],
        ['DRIVE 的回复是一份 STATUS，开头的版本字节是 STATUS 的，不是表里 DRIVE 那一格的。', 'DRIVE replies with a STATUS, so its version byte is STATUS’s, not DRIVE’s table entry.'],
        ['按偏移 1、2 找表，不要写死 40 和 22。回复比认识的长时，多出来的不管。', 'Locate the table through offsets 1 and 2 rather than hard-coding 40 and 22. Ignore anything beyond what you know.'],
        ['某格的数比自己认识的大：照自己认识的用。比一个功能需要的小，或者是 0：不提供那个功能，提示更新固件，或者改 GPS 插座的设置。', 'An entry newer than you know: use it as the version you know. Older than a feature needs, or 0: leave the feature out and suggest a firmware update or a different GPS connector setting.'],
        ['偏移 0 不是认识的版本：板上是别的固件，提示重刷。BOOTLOADER 的编号不变，照样能让它进 DFU。', 'An unknown version at offset 0 means different firmware: suggest reflashing. BOOTLOADER keeps its number, so DFU still works.'],
      ] },
    ],
  },
  {
    op: 2, version: version(2), reply: 102, open: true,
    blocks: [
      { p: ['Oxbot Duck 现在怎么样。回复 102 字节，蓝牙上一个通知收得到，平时一直读它；当遥控器时 DRIVE 的回复就是它。走路内部的数据和开机自检在 DEBUG。', 'What Oxbot Duck is doing now. The 102-byte reply fits one Bluetooth notification, so poll it; while acting as the remote, DRIVE replies with it. Walking internals and the boot self-test are in DEBUG.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '状态，见下表', 'State, below'],
        [2, 'u8', '上次停下原因，见下表', 'Last stop reason, below'],
        [3, 'u8', '标志位，见下表', 'Flags, below'],
        [4, 'u8', '谁在用舵机，按发这条请求的连接看，见下表', 'Who has the servos, as seen by the asking connection, below'],
        [5, 'u8', '在做哪个位置的动作（状态 5、6 时）；别的时候 0', 'Slot of the move running (states 5 and 6); otherwise 0'],
        [6, '8 × u8', '存储芯片位置 0–14 的模型状态，每格半个字节：位置 2k 在第 6 + k 个字节的低 4 位，2k + 1 在高 4 位（最后一个高 4 位是 0）。值见下面“模型状态”。位置 0 是走路模型，不是 1 就站不起来', 'Model state of slots 0–14 on the storage chip, a nibble each: slot 2k in the low nibble of byte 6 + k, 2k + 1 in the high nibble (the last high nibble is 0). Values under "Model state". Slot 0 is the walking model; unless it is 1 Oxbot Duck cannot stand'],
        [14, '15 × i16', '关节当前位置，原始计数，按总线顺序（ID 20–24、10–14、30–34）。松力时也每 50 ms 读；舵机不回答时是 0', 'Joint positions, raw counts, in bus order (IDs 20–24, 10–14, 30–34). Read every 50 ms even when limp; 0 when a servo does not answer'],
        [44, 'u32', '主控板时间，ms', 'Main board time, ms'],
        [48, 'u32', '最新遥控数据的年龄，ms；没收到过是 0xFFFFFFFF', 'Age of the latest receiver data, ms; 0xFFFFFFFF if none yet'],
        [52, 'u32', '舵机丢包次数', 'Servo packets lost'],
        [56, 'u32', '写目标失败次数', 'Failed target writes'],
        [60, '3 × f32', '指令 vx、vy（m/s）、wz（rad/s）', 'Command vx, vy (m/s), wz (rad/s)'],
        [72, 'f32', '嘴巴角度，度', 'Mouth angle, degrees'],
        [76, '3 × f32', '重力方向，机身坐标系，单位向量；全 0 是没有。松力时也每 50 ms 更新。倾斜 = arccos(−第 3 个分量)', 'Gravity direction, body frame, unit vector; all zero if unknown. Updated every 50 ms even when limp. Tilt = arccos(−third component)'],
        [88, '3 × f32', '角速度，rad/s', 'Angular rate, rad/s'],
        [100, 'u16', '电池电压，mV：欠压保护（6.6 V）看的就是这个数，取近 8 个采样的平均；0xFFFF 是没有读数，只插 USB 时是 0 附近。换算按 Betaflight 的 `vbat_scale=112`、参考 3.3 V，还没拿万用表核过', 'Battery voltage, mV: the value the undervoltage protection (6.6 V) goes by, the mean of the latest 8 samples; 0xFFFF without a reading, near 0 on USB alone. The conversion follows Betaflight’s `vbat_scale=112` with a 3.3 V reference and has not been checked with a meter yet'],
      ], size: 102 },
      { figure: 'joints' },
      { h3: ['状态（偏移 1）', 'State (offset 1)'] },
      { table: [H.value, H.meaning, H.servos], rows: stateRows.map(([n, zh, en, on]) => [n, [zh, en], torque(on)]) },
      { h3: ['停止原因（偏移 2）', 'Stop reason (offset 2)'] },
      { table: [H.value, H.meaning], rows: stopRows.map(([n, zh, en]) => [n, [zh, en]]) },
      { h3: ['标志位（偏移 3）', 'Flags (offset 3)'] },
      { table: [H.bit, H.meaning], rows: [
        [0, ['可以站起：关节标定载入了，走路模型就绪（位置 0 的状态是 1）', 'Ready to stand: joint calibration loaded and the walking model ready (slot 0 state 1)']],
        [1, ['遥控器连着：1 秒内收到过它的通道（和停止原因 3 同一个标准），收到过、后来断了的不算', 'Receiver there: its channels came within 1 s (the rule of stop reason 3); one heard and then gone does not count']],
        [2, ['遥控器连着，CH5 开着', 'Receiver there with CH5 on']],
        [3, ['最近一次 IMU 可用', 'Latest IMU reading usable']],
        [4, ['在用板上存的标定', 'Stored calibration in use']],
        [5, ['板上存的标定有问题', 'Stored calibration has a problem']],
        [['6、7', '6, 7'], ['0', '0']],
      ] },
      { p: ['bit1、bit2 和偏移 48 是遥控器本身的，DRIVE 在控制时也不变。', 'bit1, bit2 and offset 48 describe the receiver itself and do not change while DRIVE is in control.'] },
      { h3: ['谁在用舵机（偏移 4）', 'Who has the servos (offset 4)'] },
      { table: [H.value, H.meaning], rows: ownerRows.map(([n, zh, en]) => [n, [zh, en]]) },
      { p: ['走路状态机从站起到停下占着舵机，这时是 1、2、3，状态 7 等着重试时也是。租约只在走路状态机没占着时拿得到，所以 4、5 和 1、2、3 不会同时有。租约还剩多久不报。', 'The walking state machine holds the servos from standing up until it stops, shown as 1, 2 or 3, including state 7 while it waits to retry. The lease can only be taken while it does not, so 4 or 5 never coincide with 1, 2 or 3. The lease’s remaining time is not reported.'] },
      { h3: ['模型状态（偏移 6–13）', 'Model state (offsets 6–13)'] },
      { table: [H.value, H.meaning], rows: [
        [0, ['存储芯片里没有', 'Not on the storage chip']],
        [1, ['就绪', 'Ready']],
        [2, ['SRAM 不够', 'Not enough SRAM']],
        [3, ['自检没过', 'Self-test failed']],
        [4, ['文件损坏，或者这个位置不收这种模型（位置 0 只收走路模型）', 'File damaged, or the wrong kind for this slot (slot 0 takes only the walking model)']],
        [5, ['存储芯片读不了', 'Storage chip unreadable']],
      ] },
    ],
  },
  {
    op: 3, version: version(3), reply: 480,
    blocks: [
      { p: ['走路状态机一个控制周期的完整快照，加上开机自检的结果，480 字节，任何时候都能读。格式跟着走路网络走（61 个观测量里发前 55 个、14 个输出），换了网络可能变，变了版本加一。Oxbot Duck 现在怎么样读 STATUS。', 'A complete snapshot of one walking control cycle plus the boot self-test, 480 bytes, readable at any time. Its layout follows the walking network (the first 55 of 61 observations, 14 outputs) and may change with it, bumping the version. For Oxbot Duck’s condition read STATUS.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '状态，同 STATUS', 'State, as STATUS'],
        [2, 'u8', '上次停下原因，同 STATUS', 'Last stop reason, as STATUS'],
        [3, 'u8', '标志位，同 STATUS', 'Flags, as STATUS'],
        [4, 'u32', '主控板时间，ms', 'Main board time, ms'],
        [8, 'u32', '状态机执行了多少步', 'State machine steps run'],
        [12, 'u32', '推理了多少次', 'Inferences run'],
        [16, 'u32', '舵机丢包次数', 'Servo packets lost'],
        [20, 'u32', '写目标失败次数', 'Failed target writes'],
        [24, 'u32', '最新遥控数据的年龄，ms；没收到过是 0xFFFFFFFF', 'Age of the latest receiver data, ms; 0xFFFFFFFF if none yet'],
        [28, 'u32', '最近一次推理用的 CPU 周期数', 'CPU cycles of the latest inference'],
        [32, 'u32', '推理用过的最多 CPU 周期数', 'Most CPU cycles any inference took'],
        [36, 'f32', '走路模型（位置 0）开机自检的最大误差，rad；负数是没有走路模型、没过或者结构不对', 'Largest boot self-test error of the walking model (slot 0), rad; negative if missing, failed or the wrong shape'],
        [40, 'u32', '那次自检每次推理的 CPU 周期数；没有走路模型是 0', 'CPU cycles per inference in that self-test; 0 without a walking model'],
        [44, 'u32', '走路模型 ONNX 文件 sha256 的前 4 字节；没有是 0', 'First 4 bytes of the walking model’s ONNX sha256; 0 if none'],
        [48, 'u32', '正在用的 IMU 标定的标识：编译进固件的是文件 sha256 前 4 字节，板上存的是内容的 CRC-32', 'Identity of the IMU calibration in use: first 4 bytes of the file’s sha256 if built in, CRC-32 of the content if stored'],
        [52, 'u32', '正在用的关节标定的日期，YYYYMMDD', 'Date of the joint calibration in use, YYYYMMDD'],
        [56, 'u16', 'EOPB0 选项字节（AT32 的 SRAM 大小）的原始值', 'Raw EOPB0 option byte (AT32 SRAM size)'],
        [58, 'u16', 'CPU 主频，MHz', 'CPU clock, MHz'],
        [60, '3 × f32', '指令 vx、vy、wz', 'Command vx, vy, wz'],
        [72, 'f32', '嘴巴角度，度', 'Mouth angle, degrees'],
        [76, '3 × f32', '重力方向，机身坐标系', 'Gravity direction, body frame'],
        [88, '3 × f32', '角速度，rad/s', 'Angular rate, rad/s'],
        [100, '15 × i16', '关节当前位置，原始计数', 'Joint positions, raw counts'],
        [130, '15 × i16', '关节当前速度，原始计数', 'Joint velocities, raw counts'],
        [160, '3 × i16', '加速度计原始值', 'Raw accelerometer'],
        [166, '3 × i16', '陀螺仪原始值', 'Raw gyroscope'],
        [172, '15 × u16', '最近一次发出的目标位置', 'Latest targets sent'],
        [202, 'u8', '走路模型的权重格式：0 fp16，1 int8 每行一个缩放系数，2 int8 每 32 个输入一个；没有走路模型是 0', 'Walking model weight format: 0 fp16, 1 int8 with a scale per row, 2 int8 with a scale per 32 inputs; 0 without a walking model'],
        [203, 'u8', '开机时的 EOPB0 检查：0 正确，1 别的选项字节不是默认值、没改，2 改过一次仍不对，3 写入出错', 'Boot EOPB0 check: 0 correct, 1 other option bytes not default so left alone, 2 still wrong after one change, 3 write error'],
        [204, '55 × f32', '最近一次的观测量（模型输入的前 55 项；后 6 项永远是 0，不发）', 'Latest observations (the first 55 model inputs; the last 6 are always 0 and not sent)'],
        [424, '14 × f32', '最近一次的模型原始输出', 'Latest raw model outputs'],
      ], size: 480 },
      { p: ['和 STATUS 重复的几项是同一个时刻的：一条 DEBUG 就是一个周期的全部。', 'The fields shared with STATUS come from the same instant: one DEBUG is a whole cycle.'] },
    ],
  },
  {
    op: 4, version: version(4),
    blocks: [
      { p: ['这份固件是从哪里编出来的，一段 ASCII 文字，任何时候都能读。请求为空从头读；2 字节是起始偏移（u16）。偏移超过总长度回 `VALUE`，别的长度回 `MALFORMED`。', 'Where this firmware was built from, as ASCII text, readable at any time. An empty request reads from the start; 2 bytes give a start offset (u16). An offset past the end gets `VALUE`, any other length `MALFORMED`.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u16', '文字的总长度', 'Total text length'],
        [3, 'u16', '这一段从哪开始', 'Where this piece starts'],
        [5, '≤ 480 B', '这一段文字', 'This piece of text'],
      ] },
      { ul: [
        ['从 0 开始读，每次把偏移加上收到的长度，读到总长度为止。偏移正好等于总长度时回一段空的。', 'Read from 0, advancing the offset by what arrives, until the total. An offset equal to the total returns an empty piece.'],
        ['一行一项，第一行 `Oxbot Duck build-info 1`（固件文件里也靠这一行找到这段文字），之后按“名字=”找，不要按第几行找：`version=` 固件版本，不是从打了 tag 的干净提交编的带 `-dev`；`commit=` 40 位提交号，不在 git 里编的是 `unknown`；`dirty=` `no`，或者 `yes` 加未提交改动的指纹；每个编译开关 `名字=值`；编进固件的两份标定 `JOINT_CAL`、`IMU_CAL`：`名字=路径 sha256=前 16 位`。', 'One item per line. The first line is `Oxbot Duck build-info 1` (it is also how the text is found in a firmware file); find the rest by `name=`, not by position: `version=` the firmware version, with `-dev` unless built from a clean tagged commit; `commit=` the 40-digit commit, `unknown` outside git; `dirty=` `no`, or `yes` plus a fingerprint of the uncommitted changes; every build switch as `name=value`; the two built-in calibrations `JOINT_CAL`, `IMU_CAL` as `name=path sha256=first 16 digits`.'],
        ['不含编译时间：同样的源码和开关编出来的固件逐字节相同。', 'There is no build time: the same source and switches give byte-identical firmware.'],
      ] },
    ],
  },
  {
    op: 5, version: version(5), reply: 40,
    blocks: [
      { p: ['芯片轴向的原始读数，没经过安装角标定；机身姿态看 STATUS。', 'Raw readings in the chip’s axes, before mounting calibration; for body attitude see STATUS.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '状态：0 没启用，1 初始化中，2 就绪，3 没找到，4 SPI 出错，5 配置出错，6 没数据', 'State: 0 disabled, 1 starting, 2 ready, 3 not found, 4 SPI error, 5 configuration error, 6 no data'],
        [2, 'u8', '芯片的 WHO_AM_I，ICM-42688-P 是 0x47', 'Chip WHO_AM_I, 0x47 for the ICM-42688-P'],
        [3, 'u8', 'bit0 有样本，bit1 样本超过 50 ms 没更新', 'bit0 sample present, bit1 sample older than 50 ms'],
        [4, 'u32', '样本序号', 'Sample number'],
        [8, 'u32', '读到样本时的主控板时间，ms', 'Main board time of the sample, ms'],
        [12, 'u32', '样本的年龄，ms；没有样本是 0xFFFFFFFF', 'Sample age, ms; 0xFFFFFFFF if none'],
        [16, '3 × i16', '加速度原始值；g = 原始值 × 8 / 32768', 'Raw acceleration; g = raw × 8 / 32768'],
        [22, '3 × i16', '角速度原始值；dps = 原始值 × 1000 / 32768', 'Raw angular rate; dps = raw × 1000 / 32768'],
        [28, 'i16', '温度原始值；℃ = 原始值 / 132.48 + 25', 'Raw temperature; °C = raw / 132.48 + 25'],
        [30, '3 × u16', '加速度量程 8 g、角速度量程 1000 dps、采样率 100 Hz', 'Accelerometer range 8 g, gyro range 1000 dps, rate 100 Hz'],
        [36, 'u32', 'SPI 出错次数', 'SPI errors'],
      ], size: 40 },
    ],
  },
  {
    op: 6, version: version(6), reply: 64,
    blocks: [
      { p: ['接收机发来的东西。谁在控制看 STATUS 偏移 4。', 'What the receiver sends. Who is in control is STATUS offset 4.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', 'bit0 收到过通道，bit1 收到过链路统计', 'bit0 channels seen, bit1 link statistics seen'],
        [2, 'u32', '最新通道的年龄，ms；没收到过是 0xFFFFFFFF', 'Age of the latest channels, ms; 0xFFFFFFFF if none'],
        [6, 'u32', '最新链路统计的年龄，ms；同上', 'Age of the latest link statistics, ms; likewise'],
        [10, 'u32', '收到的通道帧数', 'Channel frames received'],
        [14, 'u32', 'CRC 错误数', 'CRC errors'],
        [18, 'u32', '串口错误数（帧错误、噪声、溢出、队列满）', 'UART errors (framing, noise, overrun, queue full)'],
        [22, '10 B', 'CRSF 链路统计（0x14）的原样内容：第 0、1 字节上行两根天线的 RSSI（−dBm），第 2 字节上行链路质量，第 3 字节上行信噪比（i8），第 7 字节下行 RSSI，第 8 字节下行链路质量', 'CRSF link statistics (0x14) as received: bytes 0 and 1 uplink RSSI of both antennas (−dBm), byte 2 uplink quality, byte 3 uplink SNR (i8), byte 7 downlink RSSI, byte 8 downlink quality'],
        [32, '16 × u16', 'CH1–CH16，11 位原始值，中间是 992；µs = (原始值 − 992) × 5 / 8 + 1500', 'CH1–CH16, 11-bit raw values, 992 at centre; µs = (raw − 992) × 5 / 8 + 1500'],
      ], size: 64 },
    ],
  },
  {
    op: 7, version: version(7), reply: 257,
    blocks: [
      { p: ['松力时把 15 颗舵机各读一遍寄存器 56–70：位置、速度、负载、电压、温度、状态、电流。上着力回 `WALKING`，有口持有租约回 `LEASED`，这两种时舵机总线一次都不碰。回复 257 字节，k 是 0–14：', 'While limp, reads registers 56–70 of each of the 15 servos: position, speed, load, voltage, temperature, status, current. Under torque it answers `WALKING`, with a lease held `LEASED`, without touching the bus. The reply is 257 bytes, k from 0 to 14:'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '舵机数，15', 'Servo count, 15'],
        ['2 + 17k', 'u8', '第 k 颗舵机的 ID，按 STATUS 的关节顺序', 'ID of servo k, in STATUS joint order'],
        ['3 + 17k', 'u8', '结果：0 读到；1 没回应（2 ms 内一个字节都没收到）；2 回包坏了（校验、长度或 ID 不对，没收完，或者太长）；3 总线错误（发之前总线被拉低、发送超时、接收时帧错误或溢出）', 'Result: 0 read; 1 no answer (nothing within 2 ms); 2 bad reply (checksum, length or ID wrong, incomplete or too long); 3 bus error (bus low before sending, send timeout, framing error or overrun)'],
        ['4 + 17k', '15 B', '寄存器 56–70 的原始字节；结果不是 0 时全是 0', 'Raw registers 56–70; all zero unless the result is 0'],
      ] },
      { ul: [
        ['每颗舵机发一条飞特 READ：`FF FF id 04 02 38 0F 校验`（指令 2，地址 56，长度 15）；回包要是 `FF FF id 11 错误字节 数据×15 校验`，ID、长度、校验都对。错误字节不保留，寄存器 65 是舵机自己的状态。', 'Each servo gets a Feetech READ, `FF FF id 04 02 38 0F checksum` (instruction 2, address 56, length 15), and must answer `FF FF id 11 error data×15 checksum` with ID, length and checksum right. The error byte is not kept; register 65 is the servo’s own status.'],
        ['每颗舵机最多等 2 ms，没回应就跳过。15 个都不回应（比如只插了 USB、舵机没上电）时一共约 30 ms。', 'Each servo gets up to 2 ms, then is skipped. With none answering (USB only, servos unpowered) the read takes about 30 ms.'],
        ['某颗舵机回得比 2 ms 还慢：它记成“没回应”，晚到的回包让下一个记成“总线错误”或“回包坏了”。', 'A servo slower than 2 ms is recorded as no answer, and its late reply makes the next one a bus error or a bad reply.'],
      ] },
      { table: [H.address, H.content], rows: [
        ['56–57', ['当前位置，第 15 位是符号位（符号加数值，不是补码）；2047 是中间，每度 4095 / 360', 'Position, bit 15 the sign (sign and magnitude, not two’s complement); 2047 is centre, 4095 / 360 per degree']],
        ['58–59', ['当前速度，第 15 位是符号位', 'Speed, bit 15 the sign']],
        ['60–61', ['负载，第 10 位是方向，0–1000 对应 0–100%', 'Load, bit 10 the direction, 0–1000 for 0–100%']],
        ['62', ['电压，0.1 V', 'Voltage, 0.1 V']],
        ['63', ['温度，℃', 'Temperature, °C']],
        ['65', ['舵机状态', 'Servo status']],
        ['69–70', ['电流，原始值', 'Current, raw']],
        [['64、66–68', '64, 66–68'], ['原样给出', 'Passed through']],
      ] },
    ],
  },
  {
    op: 8, version: version(8), reply: 79,
    blocks: [
      { p: ['查舵机总线硬件问题用的，只读，不会触发发送。', 'For servo bus hardware problems. Read-only; it never transmits.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '最近一次收发停在哪一步：0 还没有，1 发送前总线是低的，2、3、4 发送超时，5 接收出错，6 USB 会话变了，7 没等到回复，8 回复不完整，9 回复太长，10 发送完成，11 蓝牙口或 UART7 复位了', 'Where the latest exchange stopped: 0 none yet, 1 bus low before sending, 2, 3, 4 send timeout, 5 receive error, 6 USB session changed, 7 no reply, 8 incomplete reply, 9 reply too long, 10 sent, 11 Bluetooth link or UART7 reset'],
        [2, 'u8', '总线引脚现在的电平，0 或 1', 'Bus pin level now, 0 or 1'],
        [3, '17 × u32', 'USART 的 SR、CR1、CR3，接收错误标志，GPIO 的 IDR、PUPDR、MODER、OTYPER、AFR、ODR，USART 的 BRR，接收头 2 ms 的边沿数、低电平采样数、采样数、窗口周期数、最大采样间隔，中断收到的字节数', 'USART SR, CR1, CR3, receive error flags, GPIO IDR, PUPDR, MODER, OTYPER, AFR, ODR, USART BRR, then for the first 2 ms of receiving: edges, low samples, samples, window cycles, largest sample gap, and bytes taken by the interrupt'],
        [71, 'u32', '这次开机最近一次走路状态机读写舵机失败是开机后多少 ms（松力时读关节也算，只插 USB、舵机没电时一开机就有）；没失败过是 0xFFFFFFFF，后面两项也是全 FF', 'Uptime of the walking state machine’s latest failed servo read or write this boot, ms (reading joints while limp counts too, so with USB alone and unpowered servos there is one at boot); 0xFFFFFFFF if none, and the next two all FF'],
        [75, 'u16', '那时的电池电压，mV（0xFFFF 是那时没有读数）', 'Battery voltage then, mV (0xFFFF without a reading then)'],
        [77, 'u16', '失败前 256 ms 里电池电压最低多少，mV：看是不是电池掉压了', 'Lowest battery voltage in the 256 ms before, mV: whether the battery sagged'],
      ], size: 79 },
    ],
  },
  {
    op: 9, version: version(9),
    blocks: [
      { p: ['舵机总线最近一次发送的引脚电平记录，只读。24 字节的头，加发送内容的开头，加每个边沿的时刻，最多 440 字节。', 'A pin-level record of the servo bus’s latest transmission. Read-only. A 24-byte head, the start of what was sent, then the time of each edge; at most 440 bytes.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', 'bit0 有记录，bit1 边沿超过 96 个，bit2 发送内容超过 32 字节，bit3 发送完成', 'bit0 recorded, bit1 more than 96 edges, bit2 more than 32 bytes sent, bit3 send complete'],
        [2, 'u8', '开始时的电平；没有记录是 255', 'Starting level; 255 without a record'],
        [3, 'u8', '后面带了几个字节的发送内容 P，最多 32', 'Bytes of sent data that follow, P, at most 32'],
        [4, 'u16', '发送的总长度', 'Total bytes sent'],
        [6, 'u16', '边沿数 E，最多 96', 'Edge count E, at most 96'],
        [8, 'u32', 'CPU 频率，Hz', 'CPU clock, Hz'],
        [12, 'u32', '舵机总线波特率', 'Servo bus baud rate'],
        [16, 'u32', '记录的时长，CPU 周期', 'Recording length, CPU cycles'],
        [20, 'u32', '最大采样间隔，CPU 周期', 'Largest sample gap, CPU cycles'],
        [24, 'P B', '发送内容的开头', 'Start of the data sent'],
        ['24 + P', 'E × u32', '每个边沿距开始的 CPU 周期数', 'CPU cycles from the start to each edge'],
      ] },
    ],
  },
  {
    op: 10, version: version(10), reply: 19,
    blocks: [
      { p: ['每个位置上的动作用遥控器哪个通道的开关。开关跟着模型走：存的是“这个模型（按网络的指纹认）用哪个通道”，不是“这个位置用哪个通道”。把模型装到别的位置，它的开关跟过去；装了没设过的模型，就没有开关。位置 0 是走路模型，没有开关；空位置也没有；摔倒以后做的动作不用开关。没设通道的动作只能用 DRIVE 按。', 'Which receiver channel switches each slot’s move. Switches follow the model: what is stored is the channel for a model (known by its network fingerprint), not for a slot. Move a model to another slot and its switch goes with it; a model never set up has none. Slot 0, the walking model, has no switch, nor do empty slots, and the after-fall move never uses one. A move without a channel can only be triggered with DRIVE.'] },
      { ul: [
        ['请求为空：读。请求 15 字节：保存，位置 0–14 上的模型各用哪个通道（CH7 就是 7，0 是不要开关），位置 0 和空位置要是 0。', 'An empty request reads. 15 bytes save: the channel for each model in slots 0–14 (CH7 is 7, 0 none); slot 0 and empty slots must be 0.'],
        ['能用的通道是 CH6、CH7、CH9–CH16，设了的要互不相同。不合规矩回 `VALUE`，长度不是 0 或 15 回 `MALFORMED`。', 'Usable channels are CH6, CH7 and CH9–CH16, each used once at most. Breaking that gets `VALUE`; a length other than 0 or 15 gets `MALFORMED`.'],
        ['没存上就回失败，还用原来的通道：上着力 `WALKING`，存储芯片正忙 `FLASH_BUSY`，存储芯片出错 `FLASH`。保存次数不限。', 'If it was not saved the reply is a failure and the old channels stay: `WALKING` under torque, `FLASH_BUSY`, or a storage chip error `FLASH`. Saves are unlimited.'],
        ['存进存储芯片成功才换用；之后每个开关都要先关再开才算数。', 'New channels apply only once saved, and each switch must then go off and on again to count.'],
        ['没有按位置的默认：新主控板、没设过的模型都没有开关。同一个网络装在两个位置，开关给位置号小的那个。', 'There are no per-slot defaults: a new main board or a model never set up has no switch. When one network sits in two slots, the lower slot gets the switch.'],
      ] },
      { p: ['读和保存都回 19 字节：', 'Both read and save reply with 19 bytes:'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '动作的设置从哪来：0 没存过，1 保存的，2 保存的坏了（当作没存过），3 存储芯片读不了', 'Where the move settings come from: 0 never saved, 1 saved, 2 saved but damaged (treated as never saved), 3 storage chip unreadable'],
        [2, '15 × u8', '位置 0–14 上的模型现在用的通道号，0 是没有开关', 'Channel now used by the model in each of slots 0–14, 0 none'],
        [17, 'u16', '能用的通道：第 n − 1 位是 1 表示 CHn 能用', 'Usable channels: bit n − 1 set means CHn is usable'],
      ], size: 19 },
    ],
  },
  {
    op: 11, version: version(11), reply: 37,
    blocks: [
      { p: ['GPS 插座（UART7）给谁用。插座只有一个，三选一：', 'What the GPS connector (UART7) serves. There is one connector and three choices:'] },
      { table: [H.use, H.number, H.has], rows: [
        [['不用', 'Nothing'], 1, ['固件不碰这个口', 'The firmware leaves the port alone']],
        [['音频板', 'Audio board'], 2, ['SOUND；9600 波特，第一次 SOUND 时才打开串口', 'SOUND; 9600 baud, opened at the first SOUND']],
        [['开发板', 'Dev board'], 3, ['开机时打开 UART7，跑这个协议，波特率自己选', 'UART7 opens at boot and runs this protocol at the chosen baud rate']],
      ] },
      { ul: [
        ['新的 Oxbot Duck 用音频板。开机时定一次，之后不变：保存只是写进存储芯片，下一次开机才用。', 'A new Oxbot Duck uses the audio board. The choice is made once at boot: saving only writes the storage chip, used from the next boot.'],
        ['设错了不会出事：三种用途下固件都不会主动往这个口发东西。', 'A wrong setting is harmless: in no mode does the firmware send on this port unprompted.'],
        ['请求为空：读。请求 5 字节保存：用途（u8）、波特率（u32）。开发板的波特率要是回复里列出的之一，另外两种用途波特率要是 0；不合规矩回 `VALUE`，长度不是 0 或 5 回 `MALFORMED`。', 'An empty request reads. 5 bytes save: use (u8), baud rate (u32). For a dev board the rate must be one the reply lists; for the others it must be 0. Otherwise `VALUE`; a length other than 0 or 5 gets `MALFORMED`.'],
        ['只在松力时能保存。没存上就回失败，设置不变：`WALKING`、`FLASH_BUSY`，或者存储芯片出错（`FLASH`）。保存次数不限。', 'Saving works only while limp. If it was not saved the reply is a failure and nothing changes: `WALKING`, `FLASH_BUSY`, or a storage chip error (`FLASH`). Saves are unlimited.'],
        ['三个口都能读、能改，接在这个插座上的开发板也一样。', 'All three links can read and change it, including a dev board on this connector.'],
      ] },
      { p: ['回复 37 字节：', 'The reply is 37 bytes:'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, 'u8', '现在的用途（这次开机用的）', 'Current use (this boot)'],
        [2, 'u8', '保存的用途（下次开机用的）', 'Saved use (next boot)'],
        [3, 'u8', '现在的用途从哪来：0 默认（没保存过），1 保存的，2 保存的不合理、用默认，3 开机时存储芯片读不了、用默认', 'Where the current use comes from: 0 default (never saved), 1 saved, 2 saved but invalid so default, 3 storage chip unreadable at boot so default'],
        [4, 'u32', '现在的波特率；不是开发板时 0', 'Current baud rate; 0 unless dev board'],
        [8, 'u32', '保存的波特率；不是开发板时 0', 'Saved baud rate; 0 unless dev board'],
        [12, 'u8', '后面有几个波特率 B，现在是 6', 'Baud rates that follow, B, now 6'],
        [13, '6 × u32', '开发板能选的波特率，从小到大：115200、230400、460800、921600、1000000、1500000', 'Dev board baud rates, ascending: 115200, 230400, 460800, 921600, 1000000, 1500000'],
      ], size: 37 },
      { p: ['偏移 1 和 2（或者 4 和 8）不一样，就是改了还没重启。按偏移 12 读波特率表，不要写死 6 个。', 'Offsets 1 and 2 (or 4 and 8) differing means a change waits for a restart. Read the rate list through offset 12 rather than assuming 6.'] },
    ],
  },
  {
    op: 12, version: version(12),
    blocks: [
      { ul: [
        ['请求是 4 个字节 `DFU!`（长度不对 `MALFORMED`，内容不对 `VALUE`），回复不带内容。', 'The request is the 4 bytes `DFU!` (wrong length `MALFORMED`, wrong bytes `VALUE`); the reply has no content.'],
        ['回成功以后：等 0.1 秒，广播断力，断开 USB，再等 0.2 秒，复位进 AT32 的 ROM DFU。', 'After success it waits 0.1 s, broadcasts torque off, drops USB, waits 0.2 s and resets into the AT32 ROM DFU.'],
        ['回了成功就一定重启：这 0.1 秒里拨遥控器开关、发 DRIVE 的站起位都不站起（停止原因 11）。', 'Success means the reboot comes: in that 0.1 s neither the receiver’s switch nor DRIVE’s stand bit stands Oxbot Duck up (stop reason 11).'],
        ['走路状态机占着时回 `WALKING`，有口持有租约（哪个口的都算）时回 `LEASED`。', 'With the walking state machine in charge it answers `WALKING`; with a lease held on any link, `LEASED`.'],
        ['三个口都能发。之后经 USB DFU（`2E3C:DF11`）写固件；没人写的话停在 DFU 里（松力），断电再上电回到原来的固件。', 'Any link may send it. Then write the firmware over USB DFU (`2E3C:DF11`); with no one writing it stays in DFU, limp, and a power cycle returns to the old firmware.'],
        ['命令号 12 永远不变。', 'Number 12 never changes.'],
      ] },
    ],
  },
  {
    op: 13, version: version(13), open: true,
    blocks: [
      { ul: [
        ['请求为空。任何口、任何时候都执行：走路状态机停下（停止原因 8），广播断力 3 次，所有口的租约都结束。程序退出前发一次。', 'Empty request. Runs on any link at any time: the walking state machine stops (stop reason 8), torque off is broadcast 3 times, and every link’s lease ends. Send it before your program exits.'],
        ['不挑格式：请求带了字节也照样整个做完（上面三件事一样不少），只是回 `MALFORMED`，让写错的程序知道。急停不能因为格式不对只停一半。', 'Not picky: a request with bytes in it is still carried out in full (all three of the above), and answered `MALFORMED` so the program that sent it learns it is wrong. An emergency stop must not stop only halfway over a format slip.'],
        ['回复不带内容。成功只表示断力包发出去了，不表示舵机真的松了（广播没有应答）；发不出去回 `FAILED` / `SERVO_BUS`。', 'The reply has no content. Success means the torque-off packets went out, not that the servos let go (broadcasts are not acknowledged); if they could not be sent, `FAILED` / `SERVO_BUS`.'],
        ['停下以后要重新站起，遥控器或 DRIVE 的站起都要先关一次。', 'To stand again afterwards, the receiver’s or DRIVE’s stand switch must first go off once.'],
      ] },
    ],
  },
  {
    op: 14, version: version(14),
    blocks: [
      { ul: [
        ['请求、回复都不带数据。主控板经 UART4 的 TX（PA0，420000 8N1）给板载 ELRS 接收机发一帧 CRSF 对频命令：`C8 07 32 EC C8 10 01 9E E8`（同步字节、长度 7、类型 COMMAND、发给接收机、来自飞控、接收机子命令、对频、命令 CRC、帧 CRC）。', 'Empty request and reply. The main board sends the onboard ELRS receiver one CRSF bind command on UART4 TX (PA0, 420000 8N1): `C8 07 32 EC C8 10 01 9E E8` (sync, length 7, type COMMAND, to receiver, from flight controller, receiver sub-command, bind, command CRC, frame CRC).'],
        ['第一次 RX_BIND 之前 PA0 不往接收机发任何东西，之后也只发这条命令，不发遥测。', 'PA0 sends nothing before the first RX_BIND, and only this command after it, no telemetry.'],
        ['成功只表示这 9 个字节发出去了。有没有对上用 RC 看：进入对频后链路统计的年龄（偏移 6）一直变大；和遥控器连上以后恢复更新，上行链路质量（偏移 24）回到正常。', 'Success only means the 9 bytes went out. Check binding with RC: while binding, the link statistics age (offset 6) keeps growing; once bound it updates again and uplink quality (offset 24) recovers.'],
        ['发不出去回 `FAILED` / `RECEIVER_SEND`；上着力 `WALKING`，有口持有租约 `LEASED`（对频期间遥控链路是断的）；板上没有接收机 `NO_COMMAND` / `ABSENT`。', 'Unsendable: `FAILED` / `RECEIVER_SEND`; under torque `WALKING`; lease held `LEASED` (the receiver link drops while binding); no receiver on the main board `NO_COMMAND` / `ABSENT`.'],
        ['接收机要是 ELRS 3.x；老版本只能用连续上电三次的办法。', 'The receiver must run ELRS 3.x; older ones bind only by powering up three times in a row.'],
        ['对上以后，新遥控器的 CH5 要先关一次才算数：它要是开着，Oxbot Duck 不站起。遥控信号断了超过 1 秒（对频、遥控器关机、走出范围）回来以后都是这样，和开机时一样。', 'Once bound, the new transmitter’s CH5 counts only after it has been seen off once: if it is on, Oxbot Duck does not stand. The same goes whenever the radio link comes back after more than 1 s away (binding, the transmitter off, out of range), as at power-up.'],
      ] },
    ],
  },
  {
    op: 15, version: version(15), reply: 130,
    blocks: [
      { p: ['存储芯片（W25Q64，8 MB）里的模型。从地址 0 起每 512 KB 一个位置，共 15 个（0–14）。位置 0 放走路模型，1–14 放动作，哪个动作放哪格都行；每个模型怎么跑写在它的文件头里。', 'Models on the storage chip (W25Q64, 8 MB): a slot every 512 KB from address 0, 15 slots (0–14). Slot 0 holds the walking model and 1–14 moves, in any order; each model’s file header says how it runs.'] },
      { p: ['主控板的 SRAM 里只有一块 448 KB 的模型缓冲区，平时放走路模型；做动作时把那个动作读进来（约 75 ms），做完再读回走路模型。模型最大约 448 KB。请求的第 1 个字节是子命令：', 'The main board has one 448 KB model buffer in SRAM, normally holding the walking model; a move is loaded into it when it runs (about 75 ms) and the walking model is reloaded afterwards. Models are at most about 448 KB. The request’s first byte is the step:'] },
      { table: [H.step, H.args, H.does], rows: [
        ['0 READ', ['位置（u8）', 'Slot (u8)'], ['读这个位置的文件头和主控板的状态', 'Read this slot’s header and the main board’s state']],
        ['1 BEGIN', ['位置（u8）、文件头（128 字节）', 'Slot (u8), header (128 bytes)'], ['检查文件头，开始擦这个位置', 'Check the header and start erasing the slot']],
        ['2 WRITE', ['数据里的偏移（u32）、1–256 字节', 'Data offset (u32), 1–256 bytes'], ['写一页。偏移是 256 的倍数、按顺序；只有最后一页可以不满', 'Write a page. Offsets are multiples of 256, in order; only the last page may be short']],
        ['3 COMMIT', '—', ['读回全部数据核对 CRC-32，通过后写文件头，再跑自检', 'Read back all data and check the CRC-32, then write the header and run the self-test']],
        ['4 CLEAR', ['位置（u8）', 'Slot (u8)'], ['擦掉这个位置的第一个 4 KB（文件头在里面），擦完才回，最多 0.4 秒；位置 0 的话从这时起站不起来', 'Erase the slot’s first 4 KB (holding the header), replying when done, up to 0.4 s; clearing slot 0 stops Oxbot Duck standing']],
      ] },
      { ul: [
        ['请求为空、长度不对、子命令不认识回 `MALFORMED`。', 'An empty or wrong-length request, or an unknown step, gets `MALFORMED`.'],
        ['一步没做成就回失败，回复里没有下面那 130 字节；要看这个位置和上传到哪了，再发一次 READ。', 'A step that fails replies with a failure and without the 130 bytes below; send READ to see the slot and the upload.'],
        ['主控板只有一份“正在上传”的状态：两个口同时装模型会互相打乱。', 'There is a single upload in progress: two links installing at once disrupt each other.'],
      ] },
      { table: [H.reason, H.when], rows: [
        ['`WALKING`', ['BEGIN、WRITE、COMMIT、CLEAR：Oxbot Duck 上着力', 'BEGIN, WRITE, COMMIT, CLEAR: Oxbot Duck is under torque']],
        ['`FLASH_BUSY`', ['正在擦，或者后台在读模型：过一会儿再发', 'Erasing, or loading a model in the background: try again shortly']],
        ['`MODEL_FILE`', ['BEGIN：不是模型文件、文件头没通过检查，或者模型比一个位置或缓冲区大', 'BEGIN: not a model file, a header that fails its checks, or larger than a slot or the buffer']],
        ['`MODEL_KIND`', ['BEGIN：这个位置不收这种模型（位置 0 只收走路模型，别的只收动作）', 'BEGIN: the wrong kind for this slot (slot 0 takes only the walking model, the others only moves)']],
        ['`VALUE`', ['BEGIN、CLEAR：位置超出了芯片', 'BEGIN, CLEAR: a slot beyond the chip']],
        ['`ORDER`', ['WRITE、COMMIT：没 BEGIN、还没擦完、页的偏移不按顺序，或者没写完就 COMMIT', 'WRITE, COMMIT: no BEGIN, erase unfinished, pages out of order, or COMMIT before the last page']],
        ['`FLASH`', ['存储芯片没找到、读写出错、一直忙；COMMIT 读回来的和上传的不一样', 'Storage chip missing, a read or write error, or stuck busy; at COMMIT, a read-back that differs from the upload']],
      ] },
      { h3: ['上传', 'Uploading'] },
      { ol: [
        ['BEGIN：主控板检查文件头，马上开始擦这个位置。这个位置从这时起是空的，它的动作停用；位置 0 的话，从这时起到装完都站不起来。', 'BEGIN: the main board checks the header and starts erasing at once. From now the slot is empty and its move disabled; for slot 0 Oxbot Duck cannot stand until the install completes.'],
        ['隔 0.1–0.2 秒发一次 READ，等回复开头的进度不再是“进行中”：2 是擦完了，3 是失败（偏移 2 是原因）。约 1 秒。', 'Send READ every 0.1–0.2 s until the progress at the start of the reply is no longer running: 2 erased, 3 failed (reason at offset 2). About 1 s.'],
        ['WRITE：从偏移 0 开始一页一页写完。回复丢了可以把同一页原样再发一次：回成功，不重复写。', 'WRITE every page from offset 0. If a reply is lost, resend the same page unchanged: it succeeds without writing twice.'],
        ['COMMIT：主控板把数据读进 SRAM 核对 CRC-32，通过后写文件头再读回比对，接着用文件里的自检数据跑自检。0.1–0.3 秒才回。', 'COMMIT: the main board loads the data into SRAM and checks the CRC-32, writes and verifies the header, then runs the file’s self-test. It answers after 0.1–0.3 s.'],
        ['读 STATUS 偏移 6–13，看这个模型就绪没有。', 'Read STATUS offsets 6–13 to see whether the model is ready.'],
      ] },
      { p: ['任何一步失败，或者中途断电，这个位置都没有文件头，看起来是空的。', 'If any step fails, or power is lost midway, the slot has no header and reads as empty.'] },
      { h3: ['模型文件', 'Model file'] },
      { p: ['文件头加数据，上传时原样写进位置：第 0–127 字节是文件头，128–255 不用（0xFF），从第 256 字节起是数据。文件头 128 字节，格式第 5 版：', 'A header and data, written into the slot as uploaded: bytes 0–127 are the header, 128–255 unused (0xFF), data from byte 256. The header is 128 bytes, format 5:'] },
      { fields: [
        [0, '4 B', '`DOMF`；不是这 4 个字节就当没有模型', '`DOMF`; anything else means no model'],
        [4, 'u16', '格式版本，5', 'Format version, 5'],
        [6, 'u16', '文件头长度，128', 'Header length, 128'],
        [8, 'u8', '指令：0 摇杆（走路模型），1 全零，2 相位，3 按住', 'Command input: 0 sticks (walking model), 1 zeros, 2 phase, 3 hold'],
        [9, 'u8', '权重格式，同 DEBUG 偏移 202', 'Weight format, as DEBUG offset 202'],
        [10, 'u16', '自检向量的数量，1–64', 'Self-test vectors, 1–64'],
        [12, 'u32', '数据的字节数', 'Data bytes'],
        [16, 'u32', '数据的 CRC-32（和 zlib 的 crc32 相同）', 'Data CRC-32 (as zlib’s crc32)'],
        [20, 'u32', 'ONNX 文件 sha256 的前 4 个字节：网络的指纹', 'First 4 bytes of the ONNX file’s sha256: the network fingerprint'],
        [24, '16 × u16', '4 层，每层：输入数、输出数、补齐后的行长、每个缩放系数管几个输入（fp16 为 0）', '4 layers, each: inputs, outputs, padded row length, inputs per scale (0 for fp16)'],
        [56, '32 B', '显示用的名字，UTF-8，后面补 0', 'Display name, UTF-8, zero-padded'],
        [88, 'u8', '触发：0 手动（遥控器的开关或者 DRIVE），1 摔倒以后', 'Trigger: 0 manual (receiver switch or DRIVE), 1 after a fall'],
        [89, 'u8', '标志：bit0 站好就结束，bit1 站好还要两个膝回到站姿 12° 以内，bit2 有摔倒后的动作时按摔倒规则（代替偏移 90）；手动做的动作都要摇杆先回中，不是标志', 'Flags: bit0 end once steady, bit1 steady also needs both knees within 12° of stance, bit2 use the fall rule when an after-fall move exists (instead of offset 90)'],
        [90, 'u8', '倾斜超过多少度松力，0 是不限，最多 89', 'Tilt in degrees at which it goes limp, 0 none, at most 89'],
        [91, 'u8', '0', '0'],
        [92, 'u16', '时长：做多少拍（50 Hz）；0 是不限，这时要 bit0', 'Duration in ticks (50 Hz); 0 unlimited, which needs bit0'],
        [94, 'u16', '最少拍数：站好就结束的不早于它', 'Minimum ticks before ending once steady'],
        [96, 'u16', '相位转一圈的拍数；指令是相位时至少 50，别的是 0', 'Ticks per phase cycle; at least 50 for phase input, else 0'],
        [98, 'u16', '嘴从开始张开多少拍', 'Ticks the mouth opens from the start'],
        [100, 'f32', '腿的平滑 alpha：平滑后 = 上一拍 × alpha + 这一拍 × (1 − alpha)，0 ≤ alpha < 1', 'Leg smoothing alpha: smoothed = previous × alpha + current × (1 − alpha), 0 ≤ alpha < 1'],
        [104, 'f32', '头的平滑 alpha', 'Head smoothing alpha'],
        [108, '16 B', '0', '0'],
        [124, 'u32', '前 124 字节的 CRC-32', 'CRC-32 of the first 124 bytes'],
      ], size: 128 },
      { ul: [
        ['指令：相位是 (cos 2πφ, sin 2πφ, 0)，φ 从 0 起、偏移 96 那么多拍转一圈；按住是开关开着时 (1, 0, 0)、关了 (0, 0, 0)。头的输入都是 0。', 'Inputs: phase is (cos 2πφ, sin 2πφ, 0), φ from 0, one cycle per offset 96 ticks; hold is (1, 0, 0) while the switch is on, else (0, 0, 0). Head inputs are 0.'],
        ['手动：走路 1 秒以上、开关这次走路里见过关，再打开（遥控器上是 SWITCHES 给它的通道，DRIVE 是偏移 1 填了它）。', 'Manual: after walking at least 1 s, with the switch seen off during this walk, it is switched on (the SWITCHES channel on the receiver, or its slot in DRIVE offset 1).'],
        ['站好：倾斜小于 15°（要的话两个膝也回位）连续 50 拍，而且做够了最少拍数，就结束。到时长还没站好：倾斜不超过 25° 也算做完；超过就是超时，有摔倒后的动作就让摔倒规则判，没有就停下（停止原因 13）。', 'Steady: tilt under 15° (and the knees back, if asked) for 50 ticks after the minimum, and it ends. At the duration without that: tilt up to 25° still counts as done; beyond is a timeout, judged by the fall rule if there is an after-fall move, otherwise a stop (reason 13).'],
        ['摔倒：倾斜超过 55° 连续 8 拍。摆 1 秒站姿，再做摔倒后的动作（触发是 1 的动作里位置号最小的）。', 'Fall: tilt over 55° for 8 ticks. Oxbot Duck holds the stance 1 s, then runs the after-fall move (the lowest slot with trigger 1).'],
        ['走路模型（指令 0）只用偏移 89 的 bit2、偏移 90 和两个平滑系数，别的要是 0。说不通的参数（不认识的值、不会结束、相位太快、按住却由摔倒触发……）当文件头损坏，BEGIN 回 `MODEL_FILE`。', 'The walking model (input 0) uses only bit2 of offset 89, offset 90 and the two alphas; the rest must be 0. Nonsensical parameters (unknown values, never ending, phase too fast, hold triggered by a fall…) count as a damaged header: BEGIN answers `MODEL_FILE`.'],
        ['数据按主控板 SRAM 里的排法放，每个数组从 16 字节的整数倍开始，空位填 0：观测量的均值和除数，各 61 个 f32；每一层的权重（fp16 是半精度；int8 每 4 个按 w0 w2 w1 w3 存），int8 还有缩放系数（f32），然后是偏置（f32）；自检的输入（数量 × 61 个 f32），然后是期望输出（数量 × 14 个 f32）。', 'Data is laid out as in SRAM, each array starting on a 16-byte boundary, gaps zero: observation means and divisors, 61 f32 each; per layer the weights (fp16 half precision; int8 in groups of 4 stored w0 w2 w1 w3), int8 scales (f32), then biases (f32); the self-test inputs (count × 61 f32), then expected outputs (count × 14 f32).'],
        ['主控板收到文件头就检查：版本、长度、文件头 CRC-32、参数、权重格式、层的大小；数据的长度要正好等于这些大小算出来的。', 'BEGIN checks version, length, header CRC-32, parameters, weight format and layer sizes; the data length must match those sizes exactly.'],
        ['动作的开关和配音不在模型文件里，是主控板上跟着模型走的设置（SWITCHES，SOUND 的 `04`、`05`）。', 'A move’s switch and sounds are not in the file; they are main board settings that follow the model (SWITCHES, SOUND `04` and `05`).'],
      ] },
      { h3: ['回复', 'Reply'] },
      { p: ['130 字节，只说问的那个位置；模型能不能用在 STATUS 偏移 6–13。', '130 bytes about the slot asked; whether a model is usable is in STATUS offsets 6–13.'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, '11 B', '进度（上面“慢的事”，不含开头的版本）：最近一次 BEGIN 开始的擦除。是哪一件是在装的位置，做了多少、一共多少是字节', 'Progress (see "Slow work", without its version byte) for the erase begun by the latest BEGIN: the job is the slot, the counts are bytes'],
        [12, 'u32', '已经写了多少字节', 'Bytes written so far'],
        [16, 'u32', '这次上传一共多少字节；0 是没有在上传', 'Bytes in this upload; 0 when none is in progress'],
        [20, 'u8', '问的位置', 'Slot asked'],
        [21, 'u8', '这个位置：0 空，1 有模型，2 文件头损坏，3 暂时读不了（在擦或后台读），4 读不了', 'This slot: 0 empty, 1 model, 2 damaged header, 3 briefly unreadable (erasing or loading), 4 unreadable'],
        [22, 'u8', '这个模型的指令（文件头偏移 8）', 'Its command input (header offset 8)'],
        [23, 'u8', '权重格式', 'Weight format'],
        [24, 'u16', '自检向量的数量', 'Self-test vectors'],
        [26, 'u32', '数据的字节数', 'Data bytes'],
        [30, 'u32', '数据的 CRC-32', 'Data CRC-32'],
        [34, 'u32', 'ONNX 文件 sha256 的前 4 字节', 'First 4 bytes of the ONNX sha256'],
        [38, '32 B', '名字，UTF-8，后面补 0', 'Name, UTF-8, zero-padded'],
        [70, 'f32', '这个模型的自检误差，rad；负数是没做或没过', 'Self-test error, rad; negative if not run or failed'],
        [74, 'u32', '要用它的次数（走路中拨开关、DRIVE 按、摔倒以后）', 'Times requested (switch while walking, DRIVE, after a fall)'],
        [78, 'u32', '要用时没准备好的次数', 'Times not ready when requested'],
        [82, 'u32', '做完交回走路的次数', 'Times handed back to walking'],
        [86, 'u32', '到时长还倾斜超过 25° 的次数', 'Times still tilted beyond 25° at the duration'],
        [90, 'u32', '最近一次准备用了多久，µs（读进 SRAM 加核对）', 'Latest preparation time, µs (load into SRAM and check)'],
        [94, '3 B', '存储芯片的 JEDEC ID（W25Q64JV 是 EF 40 17）', 'Storage chip JEDEC ID (EF 40 17 for the W25Q64JV)'],
        [97, 'u8', 'SRAM 缓冲区里的模型：0 不在，1 正在读回，2 正在核对，3 在', 'Model in the SRAM buffer: 0 absent, 1 loading, 2 checking, 3 present'],
        [98, 'u8', '缓冲区现在给哪个位置（平时是 0）', 'Slot the buffer serves now (normally 0)'],
        [99, 'u32', '从存储芯片读进 SRAM 成功的次数', 'Successful loads from the storage chip into SRAM'],
        [103, 'u32', '读进 SRAM 失败的次数（读错或 CRC-32 不对；后台读失败 1 秒后再试）', 'Failed loads (read error or bad CRC-32; a background load retries after 1 s)'],
        [107, 'u32', '最近一次读进 SRAM 加核对用了多久，µs', 'Latest load and check time, µs'],
        [111, 'u8', '触发（文件头偏移 88）', 'Trigger (header offset 88)'],
        [112, 'u8', '标志（偏移 89）', 'Flags (offset 89)'],
        [113, 'u8', '倾斜限值（偏移 90）', 'Tilt limit (offset 90)'],
        [114, '4 × u16', '时长、最少拍数、相位一圈的拍数、嘴张开的拍数（偏移 92–99）', 'Duration, minimum, phase cycle and mouth ticks (offsets 92–99)'],
        [122, '2 × f32', '腿、头的平滑 alpha（偏移 100–107）', 'Leg and head alphas (offsets 100–107)'],
      ], size: 130 },
      { ul: [
        ['偏移 22–69 和 111–129 只在偏移 21 是 1 时有意义。位置 0 的“要用它的次数”是让走路模型就绪的次数，“没准备好”是读不回来的次数，“做完交回走路”和超时是 0。', 'Offsets 22–69 and 111–129 mean something only when offset 21 is 1. For slot 0, "requested" counts readying the walking model, "not ready" counts failed reloads, and hand-backs and timeouts are 0.'],
        ['擦除中：偏移 1 是 1、偏移 16 不是 0；擦完等着写：偏移 1 是 2、偏移 16 不是 0。', 'Erasing: offset 1 is 1 and offset 16 non-zero. Erased and awaiting pages: offset 1 is 2 and offset 16 non-zero.'],
      ] },
    ],
  },
  {
    op: 16, version: version(16),
    blocks: [
      { p: ['在主控板上做关节零点、IMU 安装角两种标定，结果存在存储芯片里，保存成功马上生效。', 'Joint zero and IMU mounting calibration on the main board, stored on the storage chip and applied as soon as a save succeeds.'] },
      { ul: [
        ['关节：15 个关节各自的零点，按关节存，没存过的用固件里的。方向不能改；窗口也不存，永远是固件里那份的窗口跟着零点平移、截到 0–4095。', 'Joints: a zero per joint, stored per joint, the firmware’s own for any not stored. Directions cannot change; windows are not stored either but are always the firmware’s windows shifted with the zero and clipped to 0–4095.'],
        ['IMU：安装角（传感器到机身的 3 × 3 旋转矩阵）和陀螺仪零偏。', 'IMU: the mounting (a 3 × 3 sensor-to-body rotation) and the gyro bias.'],
        ['种类位：bit0 关节，bit1 IMU。', 'Kind bits: bit0 joints, bit1 IMU.'],
        ['预览：采样和设关节的结果先放在预览里，不影响正在用的标定，也不写存储芯片，断电就没了。', 'Preview: captures and set-joint results go to a preview that leaves the calibration in use alone and is not written to the storage chip; it is lost at power-off.'],
        ['保存：把预览写进存储芯片，成功后马上生效。保存和恢复出厂只在松力时能做，下一次上力就按新标定站起来。', 'Save writes the preview to the storage chip and applies it at once. Saving and factory reset need Oxbot Duck limp, so the next stand-up uses the new calibration.'],
      ] },
      { table: [H.step, H.args, H.does], rows: [
        [['0 读', '0 read'], ['u8：0 正在用的，1 固件里的默认，2 预览，3 采样报告', 'u8: 0 in use, 1 firmware default, 2 preview, 3 capture report'], ['只读', 'Read only']],
        [['1 关节采样', '1 joint capture'], ['u16 关节掩码（bit k 是第 k 个关节，1–0x7FFF），u8 参考姿势（0 模型零点，1 直腿）', 'u16 joint mask (bit k for joint k, 1–0x7FFF), u8 reference pose (0 model zero, 1 straight legs)'], ['开始采样，约 1 秒', 'Start a capture, about 1 s']],
        [['2 IMU 放平', '2 IMU level'], '—', ['开始采样，10 秒', 'Start a capture, 10 s']],
        [['3 IMU 低头', '3 IMU nose-down'], '—', ['开始采样，10 秒', 'Start a capture, 10 s']],
        [['4 设关节', '4 set joint'], ['u8 舵机 ID，u16 零点（原始计数）', 'u8 servo ID, u16 zero (raw counts)'], ['把这个关节的零点放进预览，不用摆姿势', 'Put this joint’s zero in the preview, no pose needed']],
        [['5 保存', '5 save'], ['u8 种类位（1–3），u32 日期 YYYYMMDD（上位机填当天）', 'u8 kind bits (1–3), u32 date YYYYMMDD (today, from the host)'], ['把这些种类的预览写进存储芯片，成功后马上生效', 'Write those kinds’ preview to the storage chip, applied on success']],
        [['6 恢复出厂', '6 factory reset'], ['u8 种类位', 'u8 kind bits'], ['删掉存的，回到固件里的默认', 'Remove what is stored and return to the firmware default']],
        [['7 取消', '7 cancel'], '—', ['停止正在进行的采样', 'Stop the running capture']],
      ] },
      { ul: [
        ['请求为空、长度不对、子命令 8 以上回 `MALFORMED`，参数超范围回 `VALUE`。', 'An empty or wrong-length request, or a step of 8 and up, gets `MALFORMED`; out-of-range values `VALUE`.'],
        ['采样、设关节、保存、恢复出厂现在不行时回 `NOT_NOW`：`WALKING`、`LEASED`、`SAMPLING`（有采样在进行），保存和恢复出厂还有 `FLASH_BUSY`。读和取消任何时候都行。', 'Capture, set joint, save and factory reset answer `NOT_NOW` when impossible: `WALKING`, `LEASED`, `SAMPLING` (a capture running), and for save and reset also `FLASH_BUSY`. Read and cancel always work.'],
        ['保存、恢复出厂没做成就回失败，存的和正在用的都还是原来的：`ORDER`（选的种类里有还没准备好的：先采样）、`FLASH`（存储芯片出错，或者写进去读回来不一样）。', 'A failed save or reset replies with a failure and changes nothing: `ORDER` (a chosen kind has no preview: capture first) or `FLASH` (a storage chip error, or a read-back that differs).'],
        ['设关节的检查和开机载入存的标定一样：ID 是关节，零点不超过 4095。', 'Set joint checks as boot does for stored calibration: the ID is a joint and the zero at most 4095.'],
      ] },
      { p: ['回复：21 字节的头。读 0、1、2 后面接 177 字节的标定块（共 198），读 3 后面接 260 字节的采样报告（共 281），别的子命令只回头。块里的偏移从块的开头算。', 'The reply is a 21-byte head; reads 0, 1 and 2 append a 177-byte calibration block (198 in all), read 3 a 260-byte capture report (281); other steps return the head alone. Block offsets count from the block’s start.'] },
      { h3: ['头', 'Head'] },
      { fields: [
        [0, 'u8', '版本，1', 'Version, 1'],
        [1, '11 B', '进度：正在进行或最近一次的采样。是哪一件是 1 关节、2 IMU 放平、3 IMU 低头（0 是开机以来没采过）；做了多少、一共多少是 ms；失败的原因是 `CAPTURE_TORQUE` 到 `CANCELLED`', 'Progress of the running or latest capture: job 1 joints, 2 IMU level, 3 IMU nose-down (0 none since boot); counts in ms; failure reasons `CAPTURE_TORQUE` to `CANCELLED`'],
        [12, 'u8', '存储：0 没有记录，1 正常，2 坏了，3 版本不认识，4 存储芯片读不了，5 最新一条坏了、用的是前一条', 'Storage: 0 no record, 1 fine, 2 damaged, 3 unknown version, 4 storage chip unreadable, 5 newest record damaged, using the previous one'],
        [13, '2 × u8', '关节、IMU 各从哪来：0 固件里的默认，1 存的，2 存了但没通过检查、用默认', 'Where joints and IMU come from: 0 firmware default, 1 stored, 2 stored but rejected, so default'],
        [15, 'u8', '预览里准备好了哪些：种类位', 'Kinds ready in the preview: kind bits'],
        [16, 'u8', 'IMU 已经采好的姿势：bit0 放平，bit1 低头', 'IMU poses captured: bit0 level, bit1 nose-down'],
        [17, 'u16', '这次采样已经收了多少个样本', 'Samples taken in this capture'],
        [19, 'u16', '哪些关节用的是存的值：bit k', 'Joints using stored values: bit k'],
      ], size: 21 },
      { h3: ['标定块（读 0、1、2）', 'Calibration block (reads 0, 1, 2)'] },
      { fields: [
        [0, 'u8', '下面哪些种类有内容：种类位。正在用的、默认的总是 3；预览是准备好的那几种', 'Kinds with content: kind bits. Always 3 for in-use and default; the ready kinds for the preview'],
        [1, 'u32', '关节标定的日期，YYYYMMDD；预览是 0', 'Joint calibration date, YYYYMMDD; 0 in the preview'],
        [5, 'u32', 'IMU 标定的标识：编译进固件的是文件 sha256 前 4 字节，存的是内容的 CRC-32', 'IMU calibration identity: first 4 bytes of the file sha256 if built in, content CRC-32 if stored'],
        [9, '15 × 8 B', '每个关节，按总线顺序：u8 ID、i8 方向、u16 零点、u16 窗口下限、u16 窗口上限；没有的关节全是 0', 'Each joint in bus order: u8 ID, i8 direction, u16 zero, u16 window low, u16 window high; zeros for an absent joint'],
        [129, '9 × f32', '传感器到机身的旋转矩阵，按行', 'Sensor-to-body rotation, by rows'],
        [165, '3 × f32', '陀螺仪零偏，dps，传感器轴', 'Gyro bias, dps, sensor axes'],
      ], size: 177 },
      { p: ['读 0（正在用的）就是 EXCHANGE 写目标位置时查的那张表：角度 = 方向 × (原始值 − 零点) × 360 / 4095，目标位置要在窗口里。', 'Read 0 (in use) is the table EXCHANGE checks target writes against: angle = direction × (raw − zero) × 360 / 4095, and targets must lie inside the window.'] },
      { h3: ['采样报告（读 3）', 'Capture report (read 3)'] },
      { fields: [
        [0, 'u8', '关节采样：0 没做或进行中，1 成功，2 失败', 'Joint capture: 0 none or running, 1 succeeded, 2 failed'],
        [1, 'u8', '关节采样失败的原因，成功是 0', 'Joint capture failure reason, 0 on success'],
        [2, 'u8', '参考姿势：0 模型零点，1 直腿', 'Reference pose: 0 model zero, 1 straight legs'],
        [3, 'u16', '采了哪些关节：bit k', 'Joints captured: bit k'],
        [5, '15 × 11 B', '每个关节：i16 中位数、u16 散布、i16 算出的零点、i16 窗口下限、i16 窗口上限、u8 标志（1 选了，2 动了，4 零点超出 0–4095，8 窗口不合理，16 窗口截过 0 或 4095）；没选的全是 0', 'Each joint: i16 median, u16 spread, i16 computed zero, i16 window low, i16 window high, u8 flags (1 chosen, 2 moved, 4 zero outside 0–4095, 8 bad window, 16 window clipped at 0 or 4095); zeros if not chosen'],
        [170, '40 B', 'IMU 放平：u16 样本数，u8 状态（0 没做或进行中，1 成功，2 失败），u8 原因，3 × f32 平均加速度 g，3 × f32 平均角速度 dps，f32 加速度最大标准差 g，f32 角速度最大标准差 dps，f32 样本和平均方向的最大夹角 °', 'IMU level: u16 samples, u8 state (0 none or running, 1 succeeded, 2 failed), u8 reason, 3 × f32 mean acceleration g, 3 × f32 mean rate dps, f32 largest acceleration std g, f32 largest rate std dps, f32 largest angle between a sample and the mean °'],
        [210, '40 B', 'IMU 低头，同上', 'IMU nose-down, likewise'],
        [250, 'u8', '安装角计算：0 还没算，1 成功，2 失败', 'Mounting solve: 0 not yet, 1 succeeded, 2 failed'],
        [251, 'u8', '计算失败的原因', 'Solve failure reason'],
        [252, 'f32', '低头的角度，°', 'Nose-down angle, °'],
        [256, 'f32', '两次陀螺仪平均值之差，dps', 'Difference of the two gyro means, dps'],
      ], size: 260 },
      { h3: ['怎么算', 'How it is computed'] },
      { ul: [
        ['关节采样每 50 ms 读一次，共 20 次（约 950 ms），哪次读不到 `CAPTURE_NO_REPLY`。中位数是排序后的第 10 个（从 0 数），散布是最大减最小，超过 12 就是动了（`JOINT_MOVED`）。', 'A joint capture reads every 50 ms, 20 times (about 950 ms); any failed read is `CAPTURE_NO_REPLY`. The median is element 10 (from 0) after sorting; the spread is max − min, and over 12 means moved (`JOINT_MOVED`).'],
        ['零点 = round(中位数 − 参考角 × 方向 × 4095 / 360)，round 是四舍六入五成双。参考角：姿势 0 全是 0°；姿势 1（直腿）左髋俯仰（22）、左膝（23）−58.3897°，右髋俯仰（12）、右膝（13）+58.3897°，其余 0°。', 'Zero = round(median − reference × direction × 4095 / 360), rounding half to even. References: pose 0 all 0°; pose 1 (straight legs) left hip pitch (22) and left knee (23) −58.3897°, right hip pitch (12) and right knee (13) +58.3897°, others 0°.'],
        ['窗口 = 固件里的窗口 + (新零点 − 固件里的零点)，再截到 0–4095。零点不在 0–4095、截完下限不小于上限、零点不在窗口里：`JOINT_BAD`。有一个选中的关节动了或者不合理，整次失败。', 'Window = firmware window + (new zero − firmware zero), clipped to 0–4095. A zero outside 0–4095, a low bound not below the high after clipping, or a zero outside its window is `JOINT_BAD`. One moved or bad chosen joint fails the whole capture.'],
        ['IMU 每步 10 秒，收下每个新样本（100 Hz，约 1000 个，最多 1100 个）。先判断静止：样本不到 250 个 `IMU_TOO_FEW`；平均加速度或者任何一个样本的模长不在 0.85–1.15 g `NOT_GRAVITY`；某轴加速度标准差超过 0.02 g，或者某个样本和平均方向夹角超过 3° `BODY_MOVED`；某轴角速度标准差超过 0.3 dps，或者平均角速度的模长超过 2 dps `ROTATING`。', 'Each IMU step takes every new sample for 10 s (100 Hz, about 1000, at most 1100), then checks stillness: under 250 samples `IMU_TOO_FEW`; mean or any sample magnitude outside 0.85–1.15 g `NOT_GRAVITY`; an axis acceleration std over 0.02 g, or a sample more than 3° from the mean `BODY_MOVED`; an axis rate std over 0.3 dps, or a mean rate over 2 dps `ROTATING`.'],
        ['两步都采好马上算：z 是放平时平均加速度的方向；低头时的平均加速度去掉 z 分量得到 h，低头角度 = atan2(|h|, 低头 · z)，要在 10–50°（`TILT`）；x 是 −h 的方向，y = z × x，旋转矩阵的三行是 x、y、z（不是真旋转 `BAD_ROTATION`）；两次平均角速度之差的模长不超过 0.35 dps（`GYRO_DIFFERS`）；陀螺仪零偏是放平时的平均角速度。算不过时刚采的这一步记为失败，重采它。', 'With both steps captured it solves at once: z is the level mean acceleration direction; removing z from the nose-down mean gives h, and the angle atan2(|h|, nose-down · z) must be 10–50° (`TILT`); x is the direction of −h, y = z × x, and the rotation’s rows are x, y, z (not a proper rotation: `BAD_ROTATION`); the two mean rates must differ by at most 0.35 dps (`GYRO_DIFFERS`); the gyro bias is the level mean rate. A failed solve marks the latest step failed; capture it again.'],
      ] },
      { h3: ['一次完整的流程', 'A full run'] },
      { ol: [
        ['读 0 和读 1，给用户看现在的标定。', 'Read 0 and 1 to show the current calibration.'],
        ['关节：把 Oxbot Duck 摆成参考姿势、扶稳，发子命令 1，每 0.2 秒左右读 3，等进度变成完成或失败。完成后读 2 看预览，和读 1 比每个关节变了多少。', 'Joints: hold Oxbot Duck in the reference pose, send step 1, read 3 every 0.2 s or so until done or failed, then read 2 and compare each joint with read 1.'],
        ['IMU：放平扶稳发 2，等完成；低头 10–50°（推荐 30°）扶稳发 3，等完成。看报告偏移 250 是不是 1，再读 2 看预览。', 'IMU: hold it level, send 2 and wait; hold it nose-down 10–50° (30° is good), send 3 and wait. Check report offset 250 is 1, then read 2.'],
        ['确认后发 5，种类位选要保存的，日期填当天。回成功就已经生效：再读 0，头的偏移 13、14 变成 1。', 'After confirmation send 5 with the kinds to keep and today’s date. Success means it is in use: read 0 again and head offsets 13 and 14 become 1.'],
        ['想回到固件里的默认：发 6。', 'To return to the firmware default, send 6.'],
      ] },
      { p: ['中途 Oxbot Duck 被拨上力，采样作废（`CAPTURE_TORQUE`），重新开始那一步就行。', 'If torque comes on midway the capture is discarded (`CAPTURE_TORQUE`); just repeat that step.'] },
    ],
  },
  {
    op: 17, version: version(17),
    blocks: [
      { ul: [
        ['请求是 4 个字节 `ARM!`（长度不对 `MALFORMED`，内容不对 `VALUE`），回复不带内容。拿到写舵机的租约，2 秒。', 'The request is the 4 bytes `ARM!` (wrong length `MALFORMED`, wrong bytes `VALUE`); the reply has no content. It grants the servo-writing lease for 2 s.'],
        ['同一时间只有一个口能持有：别的口持有时回 `LEASED`；走路状态机占着时回 `WALKING`。', 'One link at a time: `LEASED` while another holds it, `WALKING` while the walking state machine is in charge.'],
        ['租约结束（2 秒没续、EXCHANGE 失败、回复发不出去、这个口复位、任何口的 DISARM）时广播断力。', 'When the lease ends (not renewed for 2 s, a failed EXCHANGE, an undeliverable reply, a link reset, DISARM from any link) torque off is broadcast.'],
        ['写舵机的包怎么发、哪些写要租约，见 EXCHANGE。', 'How servo packets are sent and which writes need the lease: see EXCHANGE.'],
      ] },
    ],
  },
  {
    op: 18, version: version(18),
    blocks: [
      { ul: [
        ['请求为空，回复不带内容。把租约续满 2 秒。会续满的还有：这个口已经持有时再发 ARM，每次成功的写舵机。读舵机不续：租约防的是上位机挂了、舵机还一直用着力，写舵机才是在控制。', 'Empty request and reply. Renews the lease to a full 2 s. So do ARM sent again by the link that holds it and every successful servo write. Servo reads do not: the lease guards against a dead host leaving the servos under torque, and writing is what controls them.'],
        ['没有租约时回 `NOT_ARMED`，不会替上位机重新拿：别的口发了 DISARM（急停）以后，只会重发 ARM 的上位机会重新拿到租约、把急停盖过去，发 KEEPALIVE 的马上知道租约没了。别的口持有时 `LEASED`，走路状态机占着时 `WALKING`。', 'Without the lease: `NOT_ARMED`, and it does not take the lease again for the host: after DISARM (the emergency stop) from another link, a host that only resends ARM would take the lease back and override the stop, while one sending KEEPALIVE learns at once the lease is gone. Another link holds it: `LEASED`; the walking state machine in charge: `WALKING`.'],
      ] },
    ],
  },
  {
    op: 19, version: version(19), reply: 102, open: true,
    blocks: [
      { p: ['上位机当遥控器：站起、松力、走路、张嘴、做动作，和遥控器的开关、摇杆一一对应，规矩和遥控器完全一样。请求 5 字节：', 'The host as the remote: stand, go limp, walk, open the mouth, run moves, matching the receiver’s switches and sticks one for one, under exactly the receiver’s rules. The request is 5 bytes:'] },
      { fields: [
        [0, 'u8', '开关：bit0 站起（遥控器的 CH5），bit1 张嘴（CH8）；别的位要是 0', 'Switches: bit0 stand (receiver CH5), bit1 mouth (CH8); other bits 0'],
        [1, 'u8', '按着哪个位置的动作，1–14；0 是没按。按一下（开再关）做一次，“按住”的动作按着就一直是 1', 'Slot whose move is pressed, 1–14; 0 none. A press (on, then off) runs it once; a hold move runs while held'],
        [2, 'i8', '往前（CH2），−100 到 100', 'Forward (CH2), −100 to 100'],
        [3, 'i8', '往左（CH1），−100 到 100', 'Left (CH1), −100 to 100'],
        [4, 'i8', '逆时针转（CH4），−100 到 100', 'Turn counterclockwise (CH4), −100 to 100'],
      ], size: 5 },
      { figure: 'drive' },
      { ul: [
        ['100 就是摇杆推到头，±20 以内不动。往前最快 0.2 m/s，往后 0.18 m/s；横移 0.15–0.25 m/s，转向 0.6–0.8 rad/s。', '100 is full stick; nothing moves within ±20. Top speed 0.2 m/s forward, 0.18 m/s back; sideways 0.15–0.25 m/s, turning 0.6–0.8 rad/s.'],
        ['动作：走 1 秒以后，偏移 1 填动作的位置发几条，再改回 0；哪个位置是什么动作看 MODELS。不管 SWITCHES 给没给它通道都能按；摔倒以后做的动作按了也不做。', 'Moves: after walking 1 s, send the move’s slot in offset 1 a few times, then 0; MODELS tells which slot holds what. Any move can be pressed whether or not SWITCHES gave it a channel; the after-fall move ignores presses.'],
        ['摇杆超过 ±100、偏移 0 用了别的位、位置超过 14 回 `VALUE`；长度不是 5 回 `MALFORMED`。', 'Sticks beyond ±100, other bits in offset 0, or a slot above 14 get `VALUE`; a length other than 5 `MALFORMED`.'],
      ] },
      { h3: ['谁在控制', 'Who is in control'] },
      { ul: [
        ['松力时，遥控器和 DRIVE 谁先打开站起，这一次就听谁的；同一圈里一起打开，听遥控器的。', 'While limp, whichever of the receiver and DRIVE switches stand on first is in charge this time; if both do in the same cycle, the receiver.'],
        ['另一个只能让它停：DRIVE 在控制时，遥控器把 CH5 从开拨到关就停下（停止原因 2，站起过程中是 1），遥控器别的都不管用；遥控器在控制时，DRIVE 照样回成功，但内容不管用，要停就发 DISARM。', 'The other can only stop it: under DRIVE, switching receiver CH5 from on to off stops it (reason 2, or 1 while standing up) and nothing else on the receiver counts; under the receiver, DRIVE still succeeds but has no effect, so send DISARM to stop.'],
        ['三个口同一时间只听一个：另一个连接 1 秒内发过 DRIVE 时回 `NOT_NOW` / `DRIVEN_ELSEWHERE`，它停发 1 秒以后才能换。', 'Only one link drives at a time: if another connection sent DRIVE within 1 s the answer is `NOT_NOW` / `DRIVEN_ELSEWHERE`; it can change hands 1 s after that one stops.'],
      ] },
      { h3: ['回复', 'Reply'] },
      { ul: [
        ['回复是一份 STATUS（102 字节），和这一刻这个连接发 STATUS 收到的逐字节相同；开头的版本字节是 STATUS 的。', 'The reply is a STATUS (102 bytes), byte for byte what this connection would get from STATUS at that instant; the version byte is STATUS’s.'],
        ['回复是收到这条 DRIVE 那一刻的：这条的内容要等走路状态机下一圈（20 ms 以内）才用上。', 'It reflects the moment the DRIVE arrived; its content takes effect on the next walking cycle, within 20 ms.'],
        ['经蓝牙每 100 ms 发一次时，来回中位数约 60 ms，偶尔到 250 ms。', 'Over Bluetooth at 100 ms intervals the round trip has a median of about 60 ms, occasionally 250 ms.'],
      ] },
    ],
  },
  {
    op: 20, version: version(20),
    blocks: [
      { p: ['转发一个飞特舵机包。请求：', 'Passes one Feetech servo packet through. Request:'] },
      { fields: [
        [0, 'u8', 'bit0 等舵机回复；别的位要是 0', 'bit0 wait for the servo’s reply; other bits 0'],
        [1, 'u16', '超时，1–50 ms', 'Timeout, 1–50 ms'],
        [3, '≥ 6 B', '一个飞特舵机包：`FF FF ID 长度 指令 参数… 校验`', 'One Feetech packet: `FF FF ID length instruction parameters… checksum`'],
      ] },
      { p: ['主控板先检查包，舵机总线一次都不碰：格式、指令、ID 不合规矩回 `MALFORMED`，写不在清单里回 `VALUE`。请求不到 9 字节回 `MALFORMED`，标志位或超时不对回 `VALUE`。', 'The main board checks the packet before touching the bus: bad format, instruction or ID gets `MALFORMED`, a write off the list `VALUE`. Under 9 bytes is `MALFORMED`, bad flags or timeout `VALUE`.'] },
      { table: [H.instruction, H.rule], rows: [
        [['PING（1）', 'PING (1)'], ['只能发给一颗', 'To one servo only']],
        [['READ（2）', 'READ (2)'], ['只能发给一颗；长度 1–253，不超出地址 255', 'To one servo only; length 1–253, not past address 255']],
        [['SYNC_READ（0x82）', 'SYNC_READ (0x82)'], ['ID 填 254，后面列出各 ID，不能重复；全部回包要放得下 511 字节，否则 `MALFORMED`', 'ID 254, then the IDs, without repeats; all replies must fit 511 bytes, else `MALFORMED`']],
        [['WRITE（3）', 'WRITE (3)'], ['地址要在下面的清单里', 'Address on the list below']],
        [['SYNC_WRITE（0x83）', 'SYNC_WRITE (0x83)'], ['ID 填 254；每一颗的地址和值都按清单查', 'ID 254; every servo’s address and value checked against the list']],
        [['别的', 'Others'], ['不允许', 'Not allowed']],
      ] },
      { table: [H.address, H.content, H.rule], rows: [
        [5, ['编号', 'ID'], ['只能发给一颗；1 字节，1–253', 'One servo only; 1 byte, 1–253']],
        [21, ['KP、KD', 'KP, KD'], ['正好 2 字节', 'Exactly 2 bytes']],
        [31, ['位置偏移', 'Position offset'], ['只能发给一颗；2 字节，0–4095。写之前先把 55 写 0 解锁', 'One servo only; 2 bytes, 0–4095. Unlock by writing 0 to 55 first']],
        [40, ['扭矩开关', 'Torque enable'], ['1 字节，0 或 1', '1 byte, 0 or 1']],
        [42, ['目标位置', 'Target position'], ['6 字节：位置要在这个关节正在用的标定窗口里（CALIBRATE 的读 0；不认识的 ID 是 0–4095），后面 4 字节（时间、速度）要是 0；不能广播', '6 bytes: the position within the joint’s calibrated window (CALIBRATE read 0; 0–4095 for unknown IDs), the next 4 bytes (time, speed) zero; no broadcast']],
        [['50、51', '50, 51'], '—', ['1 字节', '1 byte']],
        [55, ['锁', 'Lock'], ['1 字节，0 或 1', '1 byte, 0 or 1']],
      ] },
      { ul: [
        ['除了关扭矩（40 写 0），所有写都要先 ARM，否则 `NOT_NOW` / `NOT_ARMED`。', 'Every write except torque off (0 to 40) needs ARM first, else `NOT_NOW` / `NOT_ARMED`.'],
        ['广播写不能要回复（`VALUE`）。', 'A broadcast write cannot ask for a reply (`VALUE`).'],
        ['别的口持有租约时，EXCHANGE（只读的也算）回 `LEASED`；走路状态机占着时回 `WALKING`。这两种都不碰舵机总线。', 'While another link holds the lease, any EXCHANGE, reads included, gets `LEASED`; with the walking state machine in charge, `WALKING`. Neither touches the bus.'],
        ['回复的内容是舵机回的原始字节，几颗的回包接在一起。主控板核对过每个回包的校验、ID、长度，没有重复；舵机自己的错误字节原样留着，不算失败。', 'The reply content is the servos’ raw bytes, replies concatenated. The main board has checked each reply’s checksum, ID and length, with no repeats; a servo’s own error byte stays as is and is not a failure.'],
      ] },
      { table: [H.reason, H.when], rows: [
        ['`SERVO_SILENT`', ['要回复，舵机一个字节都没回', 'A reply was wanted and the servo sent nothing']],
        ['`SERVO_BUS`', ['发不出去，或者收的时候串口出错', 'Could not send, or a UART error while receiving']],
        ['`SERVO_REPLY`', ['收到一些字节但凑不成包；校验、ID、长度不对，或者重复；回的比放得下的多', 'Bytes that do not make a packet; wrong checksum, ID or length, or a repeat; more than fits']],
        ['`LINK_RESET`', ['收发过程中这个口复位了', 'This link reset during the exchange']],
      ] },
      { p: ['这些都是 `FAILED`。这时这个口的租约结束、广播断力；两个字节后面接着已经收到的字节（最多 510 个），供排查。', 'These are all `FAILED`. The link’s lease ends and torque off is broadcast; the two bytes are followed by whatever was received (up to 510) for diagnosis.'] },
    ],
  },
  {
    op: 21, version: version(21),
    blocks: [
      { p: ['给音频板发一条命令或者取回它发来的字节，还有自动配音、连接播报、动作配音几项设置。只有 GPS 插座设成音频板时有（新的 Oxbot Duck 默认就是），否则回 `NO_COMMAND` / `ABSENT`。不碰舵机总线，走路时也能用。音频板是 YX9100-16P（命令和 DFPlayer 一样），接 GPS 插座的 UART7，9600 8N1。', 'Sends the audio board a command or collects what it sent, and holds the automatic sound, connection announcement and move sound settings. Present only while the GPS connector serves the audio board (the default), else `NO_COMMAND` / `ABSENT`. It never touches the servo bus and works while walking. The audio board is a YX9100-16P (DFPlayer-compatible commands) on the GPS connector’s UART7, 9600 8N1.'] },
      { table: [H.length, H.content, H.does], rows: [
        [0, '—', ['只取回音频板发来的字节', 'Collect what the audio board sent']],
        [4, ['命令（u8）、参数（u16）、标志（u8）', 'Command (u8), parameter (u16), flags (u8)'], ['给音频板发一条命令。标志：bit0 改从 R7 发（线接反时用），bit1 不带校验（8 字节的帧），bit2 要音频板应答；别的位要是 0', 'Send the audio board a command. Flags: bit0 transmit on R7 instead (for swapped wires), bit1 no checksum (8-byte frame), bit2 ask for an acknowledgement; other bits 0']],
        [1, '`00`', ['读自动配音', 'Read automatic sound']],
        [3, ['`01`、开（0 或 1）、音量（0–30）', '`01`, on (0 or 1), volume (0–30)'], ['保存自动配音', 'Save automatic sound']],
        [1, '`02`', ['读连接播报', 'Read connection announcements']],
        [2, ['`03`、掩码', '`03`, mask'], ['保存连接播报', 'Save connection announcements']],
        [1, '`04`', ['读动作配音', 'Read move sounds']],
        [226, ['`05`、15 × 15 字节', '`05`, 15 × 15 bytes'], ['保存动作配音', 'Save move sounds']],
      ] },
      { ul: [
        ['发命令和取回的回复：从上一次 SOUND 到现在音频板发来的字节，最多留最新的 32 个。查询要先发命令，等 0.3 秒左右再发空请求取回答。音频板的 TX 没接时永远是空的。', 'Commands and collection reply with the bytes the audio board sent since the previous SOUND, the newest 32 at most. For a query, send the command, wait about 0.3 s, then send an empty request for the answer. Without the audio board’s TX wired it is always empty.'],
        ['命令放进 64 字节的发送队列由中断发出，主控板不等（一条约 10 ms）。放不下，或者换了 bit0 而上一条还没发完：回 `NOT_NOW` / `SOUND_FULL`，音频板发来的字节留到下一次。', 'Commands go into a 64-byte queue sent by interrupt, without waiting (about 10 ms each). If it will not fit, or bit0 changes before the previous one is out: `NOT_NOW` / `SOUND_FULL`, and received bytes wait for the next request.'],
        ['长度不在上表里，或者第 1 个字节和长度对不上：回 `MALFORMED`。开关、音量、标志超范围回 `VALUE`。', 'A length not in the table, or a first byte that does not match the length: `MALFORMED`. Out-of-range switches, volume or flags: `VALUE`.'],
        ['保存（`01`、`03`、`05`）只在松力时能做，保存次数不限。', 'Saves (`01`, `03`, `05`) need Oxbot Duck limp and are unlimited.'],
      ] },
      { h3: ['设置', 'Settings'] },
      { ul: [
        ['自动配音（`00`、`01`，都回 2 字节：开、音量；没存过是关、音量 20）：欠压、舵机出错的警告和连接播报不管开没开都放，用这个音量。开着时，上着力的 Oxbot Duck 在站起、开始走、张嘴、悬空挣扎这几个走路自己的时刻，和做动作的几个时刻，自己放音。', 'Automatic sound (`00`, `01`, both reply 2 bytes: on, volume; off at volume 20 until saved): the low-battery and servo warnings and the connection announcements play either way, at this volume. While on, Oxbot Duck under torque plays sounds by itself when standing up, starting to walk, opening its mouth, struggling in the air, and at its moves’ moments.'],
        ['连接播报（`02`、`03`，都回 1 字节掩码）：bit0 蓝牙、bit1 USB、bit2 遥控，默认 7。USB 看串口打开、关闭；蓝牙有有效的请求算连上，3 秒没有算断开；遥控看 1 秒内有没有控制帧。', 'Connection announcements (`02`, `03`, both reply a 1-byte mask): bit0 Bluetooth, bit1 USB, bit2 receiver, default 7. USB follows the serial port opening and closing; Bluetooth connects on a valid request and disconnects after 3 s without one; the receiver counts as connected with a control frame in the last second.'],
        ['动作配音（`04`、`05`，都回 226 字节）跟着模型走，和 SWITCHES 一样：存的是这个模型（按网络的指纹认）的配音，装到别的位置跟过去，没设过的模型不配音。偏移 0 是动作的设置从哪来（同 SWITCHES 偏移 1），偏移 1 起是位置 0–14 上的模型各 15 个字节：5 个时刻，每个时刻 3 个曲目号。', 'Move sounds (`04`, `05`, both reply 226 bytes) follow the model like SWITCHES: they belong to a model (known by its network fingerprint), move with it, and a model never set up has none. Offset 0 is where the move settings come from (as SWITCHES offset 1); from offset 1, 15 bytes for the model in each of slots 0–14: 5 moments, 3 track numbers each.'],
        ['时刻：0 开始（摔倒后的动作是摆完站姿、开始跑模型时），1 嘴闭上（做到文件头偏移 98 那么多拍），2 做完（交回走路），3 按住开关（从 0 变 1），4 松开开关（从 1 变 0）。', 'Moments: 0 start (for the after-fall move, when the model begins after the stance), 1 mouth closes (after header offset 98 ticks), 2 done (back to walking), 3 switch pressed (0 to 1), 4 switch released (1 to 0).'],
        ['曲目号是出厂音库里的“第几首”，只能是叫声（9–95），不能是提示语音（1–8）。一个时刻最多 3 段，不是 0 的排在前面，不重复；一段都没有是不配。到了那个时刻在这几段里放一段，一轮里不重复，相邻两轮交界也不连着放同一段。', 'Track numbers are positions in the factory sound library and must be calls (9–95), not voice prompts (1–8). Up to 3 per moment, non-zero first, no repeats; none means silence. At the moment one of them plays, without repeats within a round or across the boundary of two rounds.'],
        ['一拍只放一首：做完 > 走路张嘴 > 按住、松开 > 站起 > 开始走 > 嘴闭上 > 开始。模型没有的时刻（不张嘴的“嘴闭上”，不是按住的“按住”“松开”）存着也不响。位置 0 和空位置的 15 个字节都要是 0；不合规矩回 `VALUE`。', 'One sound per tick, by priority: done > walking mouth > press and release > standing up > starting to walk > mouth closes > start. Moments a model lacks (mouth closing without a mouth, press and release for a non-hold move) stay silent. Slot 0 and empty slots must be all zero; otherwise `VALUE`.'],
      ] },
      { h3: ['发给音频板的帧', 'Frames to the audio board'] },
      { ul: [
        ['`7E FF 06 命令 应答 参数高 参数低 校验高 校验低 EF`，校验是 FF、06、命令、应答、参数高、参数低这 6 个字节之和取负（16 位）。放第 1 首：`7E FF 06 03 00 00 01 FE F7 EF`；音量 30：`7E FF 06 06 00 00 1E FE D7 EF`。', '`7E FF 06 command ack param-high param-low checksum-high checksum-low EF`; the checksum is the negated 16-bit sum of FF, 06, command, ack, param-high and param-low. Play track 1: `7E FF 06 03 00 00 01 FE F7 EF`; volume 30: `7E FF 06 06 00 00 1E FE D7 EF`.'],
        ['常用命令：0x03 放第 N 首（按文件拷进去的先后），0x0F 按文件夹和文件编号放，0x06 音量 0–30，0x16 停止，0x0C 复位。查询：0x3F 在线的存储设备，0x42 播放状态，0x43 音量，0x47、0x48、0x49 U 盘、TF 卡、Flash 的文件数。', 'Common commands: 0x03 play track N (in copy order), 0x0F play by folder and file number, 0x06 volume 0–30, 0x16 stop, 0x0C reset. Queries: 0x3F storage online, 0x42 playback state, 0x43 volume, 0x47, 0x48, 0x49 file counts on USB, TF card and flash.'],
        ['第一次 SOUND 之前主控板不动 PB3、PB4；bit0 为 0 时 T7 发、R7 收，为 1 时对调。换口时丢掉之前收到的字节。音频板上电约 500 ms 内会先发 `7E FF 06 3F 00 00 08 xx xx EF`（Flash 在线），在那之前发的命令不处理。', 'PB3 and PB4 stay untouched until the first SOUND; with bit0 clear T7 transmits and R7 receives, set they swap, and received bytes are dropped on a swap. Within about 500 ms of power-up the audio board sends `7E FF 06 3F 00 00 08 xx xx EF` (flash online) and ignores commands sent before.'],
      ] },
    ],
  },
];
