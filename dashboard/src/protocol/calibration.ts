// 正在用的关节标定（零点、方向、目标窗口），按舵机 ID：连上时读一次，好几页要用（概览、控制、三维模型）。
// 从 CALIBRATE 的"读 0：正在用的"拿（以前另有一条 CALIBRATION 只回这张表，删了）。
// 回复是 21 字节的头，后面是 177 字节的标定块：种类、日期（u32）、IMU 的标识（u32），
// 然后 15 个关节，每个 8 字节，按总线顺序。正在用的表里没有的关节在块里全是 0，这里跳过。
// 标定页自己的完整解码在 modules/calibration/protocol.ts。

import { Reader } from './bytes';
import { ProtocolError } from './errors';

export interface JointCalibration {
  zero_raw: number;
  direction_sign: number;
  goal_min_raw: number;
  goal_max_raw: number;
}

export interface Calibration {
  /** CALIBRATE 回复的版本 */
  version: number;
  calibrated_on: string;
  joints: Record<number, JointCalibration>;
}

/** CALIBRATE 的请求：子命令 0（读），0（正在用的） */
export const JOINT_TABLE_REQUEST = Uint8Array.of(0, 0);
/** CALIBRATE 回复的版本 */
const CALIBRATE_VERSION = 1;
const HEAD = 21;
const BLOCK = 177;

export function decodeJointTable(bytes: Uint8Array): Calibration {
  if (bytes.length !== HEAD + BLOCK || bytes[0] !== CALIBRATE_VERSION) {
    throw new ProtocolError(`unsupported CALIBRATE reply for the joint table: version ${bytes[0]}, ${bytes.length} bytes`);
  }
  const r = new Reader(bytes);
  const joints: Record<number, JointCalibration> = {};
  for (let k = 0; k < 15; k++) {
    const o = HEAD + 9 + 8 * k;
    const id = r.u8(o);
    const sign = r.i8(o + 1);
    if (id === 0 && sign === 0) {
      continue; // 正在用的表里没有这个关节
    }
    const zero = r.u16(o + 2);
    const lo = r.u16(o + 4);
    const hi = r.u16(o + 6);
    if (id in joints || id < 1 || id > 253 || (sign !== 1 && sign !== -1) || !(lo <= zero && zero <= hi && hi <= 4095)) {
      throw new ProtocolError('invalid joint in the calibration in use');
    }
    joints[id] = { zero_raw: zero, direction_sign: sign, goal_min_raw: lo, goal_max_raw: hi };
  }
  return { version: bytes[0]!, calibrated_on: String(r.u32(HEAD + 1)), joints };
}

/** 关节角度 = 方向 × (原始值 − 零点) × 360 / 4095（duck-onboard src/joints.c） */
export const rawToDeg = (cal: JointCalibration, raw: number): number =>
  (cal.direction_sign * (raw - cal.zero_raw) * 360) / 4095;
