// 桥接协议的命令编号、回复的类别和失败的原因（duck-onboard docs/protocol.md）。
//
// 这里只列配置器会发的命令。INFO 连上以后先发一次：板上是什么固件、哪只机器鸭、有哪些命令（protocol/info.ts）。KEEPALIVE 故意不列。EXCHANGE 和 ARM 只有舵机设置模块发，
// 舵机包只能用 protocol/servoBus.ts 编，编不出让舵机用力的写。DRIVE 只有控制模块发：网页当遥控器，
// 机器鸭怎么动由固件的走路状态机按遥控器的规矩定。AUX_PORT 只有 GPS 插座模块发。
// test/protocol/requests.test.ts 检查 KEEPALIVE 不在表里、servoBus 拒绝让舵机用力的写、DRIVE 只在控制模块里用；
// test/protocol/numbers.test.ts 拿固件的命令号（duck-onboard-vectors.json 的 commands）逐个核对这张表。
//
// 编号从 1 开始且没有洞：读 1–9，设置 10–11，马上做完的事 12–14，慢的事 15–16，
// 要一直发的 17–19，原样转发 20–21。INFO 是 1、BOOTLOADER 是 12，一直没变过：新网页认得出任何一版固件，也能让它进 DFU 重刷。

export const Op = {
  // 读
  INFO: 1,
  STATUS: 2,
  // 走路状态机一个周期的完整快照和开机自检（protocol/debug.ts）：连上、板子重启、走路模型换了时读
  DEBUG: 3,
  // 4 BUILD_INFO、5 IMU 配置器不发
  RC: 6,
  SERVO_INFO: 7,
  // 舵机总线的硬件：配置器只用末尾舵机出错时的电池（概览页的供电卡）；9 BUS_TRACE 不发。开机原因从 INFO 读
  BUS_DIAGNOSTICS: 8,
  // 设置
  SWITCHES: 10,
  AUX_PORT: 11,
  // 马上做完的事
  BOOTLOADER: 12,
  DISARM: 13,
  RX_BIND: 14,
  // 慢的事
  MODELS: 15,
  CALIBRATE: 16,
  // 要一直发的；18 是 KEEPALIVE，见 NEVER_SENT
  ARM: 17,
  DRIVE: 19,
  // 原样转发
  EXCHANGE: 20,
  SOUND: 21,
} as const;

export type Opcode = (typeof Op)[keyof typeof Op];

/** 固件里有、但配置器永远不发的命令：KEEPALIVE（配置器的写都很短，不用续写权限） */
export const NEVER_SENT = [18] as const;

/**
 * 回复的第 1 个字节：哪一类。类别回答"上位机该怎么办"：
 * NO_COMMAND 不提供这个功能；BAD_REQUEST 是网页写错了或者给的文件不对；NOT_NOW 条件变了再发；FAILED 多半是硬件或数据的问题。
 * 不是 OK 时第 2 个字节是原因（Why）。
 */
export const Reply = {
  OK: 0,
  BAD_FRAME: 1,
  NO_COMMAND: 2,
  BAD_REQUEST: 3,
  NOT_NOW: 4,
  FAILED: 5,
} as const;

export type ReplyStatus = (typeof Reply)[keyof typeof Reply];

/**
 * 失败的原因：全协议一张表，编号不重复，按类别分段（1–15 BAD_FRAME，16–31 NO_COMMAND，32–63 BAD_REQUEST，64–95 NOT_NOW，96–255 FAILED）。
 * 编号和名字照 firmware/docs/protocol.md；每个原因的话在 i18n 的 why.<编号>。
 * "慢的事"后来怎样了也用这张表：MODELS 偏移 9、CALIBRATE 公共头偏移 11、采样报告里的各个结果。
 */
export const Why = {
  // 一个原因只在网页或者用户要做不同的事时才单列；每一类从原来的起点开始，类里连着编
  FRAME: 1,
  ABSENT: 16,
  MALFORMED: 32,
  VALUE: 33,
  ORDER: 34,
  MODEL_FILE: 35,
  MODEL_KIND: 36,
  WALKING: 64,
  LEASED: 65,
  NOT_ARMED: 66,
  FLASH_BUSY: 67,
  SAMPLING: 68,
  DRIVEN_ELSEWHERE: 69,
  SOUND_FULL: 70,
  INTERNAL: 96,
  LINK_RESET: 97,
  SERVO_SILENT: 98,
  SERVO_BUS: 99,
  SERVO_REPLY: 100,
  RECEIVER_SEND: 101,
  FLASH: 102,
  CAPTURE_TORQUE: 103,
  CAPTURE_NO_REPLY: 104,
  JOINT_MOVED: 105,
  JOINT_BAD: 106,
  IMU_UNUSABLE: 107,
  IMU_TOO_FEW: 108,
  NOT_GRAVITY: 109,
  BODY_MOVED: 110,
  ROTATING: 111,
  TILT: 112,
  GYRO_DIFFERS: 113,
  BAD_ROTATION: 114,
  CANCELLED: 115,
} as const;

export type WhyCode = (typeof Why)[keyof typeof Why];

/** 原因属于哪一类：编号是按类别分段的，所以只看原因也知道；0 是没有失败 */
export function replyOf(why: number): ReplyStatus {
  return why === 0 ? Reply.OK : why < 16 ? Reply.BAD_FRAME : why < 32 ? Reply.NO_COMMAND : why < 64 ? Reply.BAD_REQUEST : why < 96 ? Reply.NOT_NOW : Reply.FAILED;
}

const names = (table: Record<string, number>) => Object.fromEntries(Object.entries(table).map(([k, v]) => [v, k])) as Record<number, string>;
const REPLY_NAMES = names(Reply);
const WHY_NAMES = names(Why);

export const replyName = (status: number): string => REPLY_NAMES[status] ?? `UNKNOWN_STATUS_${status}`;
export const whyName = (why: number): string => WHY_NAMES[why] ?? `UNKNOWN_REASON_${why}`;

export const replyOpcode = (opcode: number): number => opcode | 0x80;
