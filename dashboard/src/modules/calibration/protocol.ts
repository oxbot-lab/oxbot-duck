// CALIBRATE：板上标定，逐字节的表在 duck-onboard docs/protocol.md 的 CALIBRATE 一节，
//
// 两种标定（关节零点、IMU 安装角）的算法都在固件里，这里只编请求、解回复：
// 回复（子命令排成没有洞的 0–7，设关节是 4）：开头 12 字节是采样的进度（和装模型的擦除同一种，protocol/progress.ts），
// 后面是标定的状态，读的时候再接一份标定或者采样报告；没有抄回来的、总是同一个值的、保留的字节。
// 保存、恢复出厂没做成回的是失败（类别 + 原因）；采样没成的原因、报告里的各个结果是全协议那张原因表里的编号。别的版本不认。
// 采样 → 等进度不再是"进行中"（反复读 3）→ 读 2 看预览 → 用户确认后保存（立即生效）。

import { Reader } from '../../protocol/bytes';
import { ProtocolError } from '../../protocol/errors';
import type { Progress } from '../../protocol/progress';
import { decodeProgress, PROGRESS_BYTES } from '../../protocol/progress';

/** 种类位 */
export const CalKind = { JOINTS: 1, IMU: 2 } as const;
export const ALL_KINDS = CalKind.JOINTS | CalKind.IMU;

/** 子命令 0「读」读什么 */
export const CalRead = { ACTIVE: 0, DEFAULTS: 1, PREVIEW: 2, REPORT: 3 } as const;

/** 关节采样的参考姿势 */
export const RefPose = { MODEL_ZERO: 0, STRAIGHT_LEG: 1 } as const;

/** 进度的"是哪一件"（偏移 3）：正在进行或最近一次的采样 */
export const SampleKind = { NONE: 0, JOINTS: 1, IMU_LEVEL: 2, IMU_NOSE: 3 } as const;

/** 关节采样报告里每个关节的标志 */
export const JointFlag = { SELECTED: 1, MOVED: 2, ZERO_OUT_OF_RANGE: 4, BAD_WINDOW: 8, CLAMPED: 16 } as const;

const HEADER = 21;
/** 回复的版本（偏移 0） */
export const CALIBRATE_VERSION = 1; // 第一个版本发出去以前都是 1
const BLOCK = 177;
const REPORT = 260;
const JOINT_REPORT = 11;
const IMU_STEP = 40;

// ---------- 请求 ----------

export const calibrateRequest = {
  read: (what: number) => Uint8Array.of(0, what),
  /** mask：bit k = 总线顺序第 k 个关节，1–0x7FFF */
  sampleJoints: (mask: number, pose: number) => Uint8Array.of(1, mask & 0xff, (mask >> 8) & 0xff, pose),
  imuLevel: () => Uint8Array.of(2),
  imuNose: () => Uint8Array.of(3),
  /** kinds：种类位 1–3；date：YYYYMMDD，板子不检查 */
  save: (kinds: number, date: number) => {
    const out = new Uint8Array(6);
    out[0] = 5;
    out[1] = kinds;
    new DataView(out.buffer).setUint32(2, date >>> 0, true);
    return out;
  },
  /** 恢复出厂：删掉这些种类的存储，立即回到编译期默认 */
  reset: (kinds: number) => Uint8Array.of(6, kinds),
  cancel: () => Uint8Array.of(7),
};

/** 今天的日期，YYYYMMDD，保存时填 */
export function todayYmd(now = new Date()): number {
  return now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
}

// ---------- 回复 ----------

export interface CalHeader {
  version: number;
  /** 偏移 0–11：采样。which 是采样的种类（SampleKind），done、total 是毫秒；失败时 why 是原因 */
  progress: Progress;
  /** 存储：0 没有记录，1 正常，2 坏了，3 版本不认识，4 片外 Flash 读不了，5 最新一条坏了、用前一条 */
  storage: number;
  /** 各种标定从哪来：0 编译期默认，1 存储，2 存了但没通过检查、用默认 */
  joints_source: number;
  imu_source: number;
  /** 预览里准备好了哪些：种类位 */
  preview_kinds: number;
  /** IMU 已经采好的姿势：bit0 放平，bit1 低头 */
  imu_poses: number;
  /** 这次采样已经收了多少个样本 */
  sample_count: number;
  /** 哪些关节用的是存储的值：bit k */
  stored_joints: number;
}

export interface CalJoint {
  id: number;
  sign: number;
  zero: number;
  lo: number;
  hi: number;
}

export interface CalBlock {
  /** 下面哪些种类有内容 */
  kinds: number;
  joint_date: number;
  imu_id: string;
  /** 15 个关节，总线顺序 */
  joints: CalJoint[];
  /** 传感器到机身的旋转矩阵，按行排 */
  mount: number[];
  /** 陀螺仪零偏，dps，传感器轴 */
  gyro_bias_dps: number[];
}

export interface JointSample {
  median: number;
  spread: number;
  zero: number;
  lo: number;
  hi: number;
  flags: number;
}

export interface ImuStep {
  samples: number;
  /** 0 没做过或进行中，1 成功，2 失败 */
  state: number;
  /** 没成的原因（Why 里的编号），成功是 0 */
  result: number;
  accel_g: number[];
  gyro_dps: number[];
  accel_std_g: number;
  gyro_std_dps: number;
  max_angle_deg: number;
}

export interface CalReport {
  /** 0 没做过或进行中，1 成功，2 失败 */
  joints_state: number;
  joints_result: number;
  joints_pose: number;
  joints_mask: number;
  joints: JointSample[];
  level: ImuStep;
  nose: ImuStep;
  /** 安装角计算：0 还没算，1 成功，2 失败 */
  compute_state: number;
  compute_result: number;
  nose_angle_deg: number;
  gyro_diff_dps: number;
}

export interface CalReply {
  header: CalHeader;
  block?: CalBlock;
  report?: CalReport;
}

const hex8 = (v: number) => v.toString(16).padStart(8, '0');

function decodeHeader(bytes: Uint8Array, r: Reader): CalHeader {
  const o = PROGRESS_BYTES;
  return {
    version: r.u8(0),
    progress: decodeProgress(bytes),
    storage: r.u8(o),
    joints_source: r.u8(o + 1),
    imu_source: r.u8(o + 2),
    preview_kinds: r.u8(o + 3),
    imu_poses: r.u8(o + 4),
    sample_count: r.u16(o + 5),
    stored_joints: r.u16(o + 7),
  };
}

function decodeBlock(r: Reader, o: number): CalBlock {
  const joints: CalJoint[] = [];
  for (let k = 0; k < 15; k++) {
    const j = o + 9 + 8 * k;
    joints.push({ id: r.u8(j), sign: r.i8(j + 1), zero: r.u16(j + 2), lo: r.u16(j + 4), hi: r.u16(j + 6) });
  }
  return {
    kinds: r.u8(o),
    joint_date: r.u32(o + 1),
    imu_id: hex8(r.u32(o + 5)),
    joints,
    mount: r.many('f32', o + 129, 9),
    gyro_bias_dps: r.many('f32', o + 165, 3),
  };
}

function decodeImuStep(r: Reader, o: number): ImuStep {
  return {
    samples: r.u16(o),
    state: r.u8(o + 2),
    result: r.u8(o + 3),
    accel_g: r.many('f32', o + 4, 3),
    gyro_dps: r.many('f32', o + 16, 3),
    accel_std_g: r.f32(o + 28),
    gyro_std_dps: r.f32(o + 32),
    max_angle_deg: r.f32(o + 36),
  };
}

function decodeReport(r: Reader, o: number): CalReport {
  const joints: JointSample[] = [];
  for (let k = 0; k < 15; k++) {
    const j = o + 5 + JOINT_REPORT * k;
    joints.push({ median: r.i16(j), spread: r.u16(j + 2), zero: r.i16(j + 4), lo: r.i16(j + 6), hi: r.i16(j + 8), flags: r.u8(j + 10) });
  }
  const imu = o + 5 + JOINT_REPORT * 15;
  const solve = imu + 2 * IMU_STEP;
  return {
    joints_state: r.u8(o),
    joints_result: r.u8(o + 1),
    joints_pose: r.u8(o + 2),
    joints_mask: r.u16(o + 3),
    joints,
    level: decodeImuStep(r, imu),
    nose: decodeImuStep(r, imu + IMU_STEP),
    compute_state: r.u8(solve),
    compute_result: r.u8(solve + 1),
    nose_angle_deg: r.f32(solve + 2),
    gyro_diff_dps: r.f32(solve + 6),
  };
}

export function decodeCalibrate(bytes: Uint8Array): CalReply {
  if (bytes.length < HEADER || bytes[0] !== CALIBRATE_VERSION) {
    throw new ProtocolError('unsupported CALIBRATE reply version or length');
  }
  const r = new Reader(bytes);
  const header = decodeHeader(bytes, r);
  if (bytes.length === HEADER) {
    return { header };
  }
  if (bytes.length === HEADER + BLOCK) {
    return { header, block: decodeBlock(r, HEADER) };
  }
  if (bytes.length === HEADER + REPORT) {
    return { header, report: decodeReport(r, HEADER) };
  }
  throw new ProtocolError(`CALIBRATE reply is ${bytes.length} bytes`);
}

export const jointDeg = (j: CalJoint, raw: number): number => (j.sign * (raw - j.zero) * 360) / 4095;
