// STATUS 的解码：机器鸭现在怎么样。102 字节，逐字节的表在 duck-onboard docs/protocol.md。
// 模型只有一种，做动作只有一个状态，偏移 5 说是哪个位置；15 个位置的模型状态各占半个字节；末尾是电池电压。
// 小到蓝牙一个通知收得完。当遥控器时 DRIVE 的回复就是一份 STATUS，用同一个解码。走路内部的数据（网络的输入输出、目标位置、计时）和开机自检在 DEBUG（protocol/debug.ts）。
//
// 字段名故意和 duck-onboard tools/onboard.py 的 decode() 完全一样（下划线命名），不改成驼峰：测试直接拿 Python 的输出逐字段比对。

import { Reader } from './bytes';
import { ProtocolError } from './errors';

/** 第一个版本发出去以前所有命令都是 1 */
export const STATUS_VERSION = 1;
export const STATUS_BYTES = 102;
/** 片外 Flash 里走路状态机用的位置：0 是走路模型，1–14 放动作 */
export const MODEL_SLOTS = 15;
export const WALK_SLOT = 0;

/**
 * STATUS 偏移 1 的状态（duck-onboard include/walker.h 的 walker_state_t，状态码 0–6）。
 * 名字和固件的一样，只有两处是配置器自己的叫法：LIMP 是固件的 IDLE，STOPPED 是 WAIT_OFF（test/protocol/numbers.test.ts 核对）。
 * 5、6 时偏移 5（action_slot）是在做的那个位置。
 */
export const DuckState = {
  BOOT: 0,
  LIMP: 1,
  STANDING_UP: 2,
  WALKING: 3,
  STOPPED: 4,
  /** 在做一个动作 */
  ACTING: 5,
  /** 摔倒了，上着力摆站姿，1 秒后做摔倒后的动作 */
  FALLEN: 6,
  /** 自动起身卡住，松力检查是否可以重试。原控制端仍保留控制权。 */
  STALL_RETRY: 7,
} as const;

/** 松力的状态：开机、待命、已停止。只有这几种状态下能读舵机、标定、对频（duck-onboard docs/protocol.md） */
export const LIMP_STATES: ReadonlySet<number> = new Set([DuckState.BOOT, DuckState.LIMP, DuckState.STOPPED]);

/**
 * STATUS 偏移 4：谁在用舵机，按发请求的这条连接看。走路状态机从站起到停下占着（遥控器或者某条连接的 DRIVE 在开），
 * 否则可能有一条连接直接发舵机包（ARM 着）；两样不会同时有。
 */
export const BusUser = {
  /** 没人：松力 */
  FREE: 0,
  /** 遥控器在控制 */
  REMOTE: 1,
  /** 这条连接在当遥控器 */
  THIS_DRIVES: 2,
  /** 另一条连接在当遥控器 */
  OTHER_DRIVES: 3,
  /** 这条连接直接控制着舵机（ARM） */
  THIS_LEASE: 4,
  /** 另一条连接直接控制着舵机 */
  OTHER_LEASE: 5,
} as const;

export interface DuckStatus {
  version: number;
  state: number;
  last_stop: number;
  ready: boolean;
  /** 遥控器连着：1 秒内收到过（和停止原因 3 同一个标准）；收到过、后来断了的是 false */
  rc_valid: boolean;
  /** 遥控器连着，CH5 开着 */
  switch_on: boolean;
  imu_valid: boolean;
  stored_calibration: boolean;
  calibration_problem: boolean;
  /** 谁在用舵机：BusUser */
  bus_user: number;
  /** 在做哪个位置的动作（状态 5、6 时）；别的时候 0 */
  action_slot: number;
  /** 位置 0–14 的模型状态（0 Flash 里没有，1 就绪，2 SRAM 不够，3 自检失败，4 文件损坏或这个位置不收它，5 片外 Flash 读不了）；位置 0 是走路模型，不是 1 就站不起来 */
  model_status: number[];
  /** 15 个关节的原始计数，总线顺序（ID 20–24、10–14、30–34） */
  position: number[];
  now_ms: number;
  /** 从没收到过遥控数据时为 null */
  rc_age_ms: number | null;
  lost_replies: number;
  write_errors: number;
  cmd: number[];
  mouth_deg: number;
  /** 重力方向，机身坐标系单位向量；全 0 表示没有 */
  grav: number[];
  gyro_rad: number[];
  /** 机身和竖直方向的夹角；没有重力数据时为 null */
  tilt_deg: number | null;
  /** 电池电压，mV：欠压保护（6.6 V）看的就是这个数；没有读数时为 null。换算还没拿万用表核过 */
  battery_mv: number | null;
}

/** 偏移 3 的标志位：bit6、bit7 不用。DEBUG 偏移 3 是同一个字节 */
export function flagsOf(flags: number) {
  return {
    ready: !!(flags & 1),
    rc_valid: !!(flags & 2),
    switch_on: !!(flags & 4),
    imu_valid: !!(flags & 8),
    stored_calibration: !!(flags & 16),
    calibration_problem: !!(flags & 32),
  };
}

export const tiltOf = (g: readonly number[]): number | null =>
  g.some((v) => v !== 0) ? Math.acos(Math.max(-1, Math.min(1, -(g[2] ?? 0)))) * (180 / Math.PI) : null;

export function decodeStatus(bytes: Uint8Array): DuckStatus {
  const version = bytes[0] ?? -1;
  const r = new Reader(bytes);
  if (version < STATUS_VERSION) {
    throw new ProtocolError(`unknown STATUS version ${version}`);
  }
  // 至少这么长：固件以后往末尾加字段，旧网页照样解得出认识的部分
  if (bytes.length < STATUS_BYTES) {
    throw new ProtocolError(`STATUS version ${version} is ${bytes.length} bytes, shorter than ${STATUS_BYTES}`);
  }
  const rcAge = r.u32(48);
  const battery = r.u16(100);
  const grav = r.many('f32', 76, 3);
  // 每个位置半个字节：位置 2k 在第 6+k 个字节的低 4 位，2k+1 在高 4 位
  const model_status = Array.from({ length: MODEL_SLOTS }, (_, slot) => (r.u8(6 + (slot >> 1)) >> ((slot & 1) * 4)) & 0x0f);
  return {
    version,
    state: r.u8(1),
    last_stop: r.u8(2),
    ...flagsOf(r.u8(3)),
    bus_user: r.u8(4),
    action_slot: r.u8(5),
    model_status,
    position: r.many('i16', 14, 15),
    now_ms: r.u32(44),
    rc_age_ms: rcAge === 0xffffffff ? null : rcAge,
    lost_replies: r.u32(52),
    write_errors: r.u32(56),
    cmd: r.many('f32', 60, 3),
    mouth_deg: r.f32(72),
    grav,
    gyro_rad: r.many('f32', 88, 3),
    tilt_deg: tiltOf(grav),
    battery_mv: battery === 0xffff ? null : battery,
  };
}

export const isLimp = (s: DuckStatus): boolean => LIMP_STATES.has(s.state);
