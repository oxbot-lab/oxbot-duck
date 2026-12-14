// DEBUG 的解码：走路状态机一个周期的完整快照，加开机自检。480 字节；
// 偏移 3 的标志位、状态和停止原因和 STATUS 的一样，动作模型的计数在 MODELS。
// 是给记录、核对走路的工具用的；配置器连上、板子重启、走路模型换了时读，拿里面走路模型的几样（自检误差、指纹、权重格式）和主频。
// 它的格式跟着走路网络走（61 个观测量里发前 55 个，后 6 个永远是 0），换了网络可能变。
//
// 字段名和 duck-onboard tools/onboard.py 的 decode_debug() 完全一样，测试拿 Python 的输出逐字段比对。

import { hex8, Reader } from './bytes';
import { ProtocolError } from './errors';
import { flagsOf, tiltOf } from './status';

export const DEBUG_VERSION = 1;
export const DEBUG_BYTES = 480;

export interface DuckDebug {
  version: number;
  state: number;
  last_stop: number;
  ready: boolean;
  rc_valid: boolean;
  switch_on: boolean;
  imu_valid: boolean;
  stored_calibration: boolean;
  calibration_problem: boolean;
  now_ms: number;
  steps: number;
  policy_steps: number;
  lost_replies: number;
  write_errors: number;
  rc_age_ms: number | null;
  policy_cycles: number;
  policy_cycles_max: number;
  /** 开机自检的最大误差，rad；负数表示模型结构不对 */
  selftest_error: number;
  selftest_cycles: number;
  model_sha: string;
  imu_sha: string;
  joint_calibration_date: number;
  eopb0: number;
  cpu_mhz: number;
  cmd: number[];
  mouth_deg: number;
  grav: number[];
  gyro_rad: number[];
  position: number[];
  speed: number[];
  accel_raw: number[];
  gyro_raw: number[];
  goals: number[];
  /** 走路模型的权重格式：0 fp16，1 int8 每行一个缩放系数，2 int8 每 32 个输入一个 */
  weights: number;
  eopb0_result: number;
  obs: number[];
  action: number[];
  tilt_deg: number | null;
}

export function decodeDebug(bytes: Uint8Array): DuckDebug {
  if (bytes.length < DEBUG_BYTES || bytes[0] !== DEBUG_VERSION) {
    throw new ProtocolError(`unsupported DEBUG reply: version ${bytes[0]}, ${bytes.length} bytes`);
  }
  const r = new Reader(bytes);
  const flags = r.u8(3);
  const rcAge = r.u32(24);
  const grav = r.many('f32', 76, 3);
  return {
    version: r.u8(0),
    state: r.u8(1),
    last_stop: r.u8(2),
    ...flagsOf(flags),
    now_ms: r.u32(4),
    steps: r.u32(8),
    policy_steps: r.u32(12),
    lost_replies: r.u32(16),
    write_errors: r.u32(20),
    rc_age_ms: rcAge === 0xffffffff ? null : rcAge,
    policy_cycles: r.u32(28),
    policy_cycles_max: r.u32(32),
    selftest_error: r.f32(36),
    selftest_cycles: r.u32(40),
    model_sha: hex8(r.u32(44)),
    imu_sha: hex8(r.u32(48)),
    joint_calibration_date: r.u32(52),
    eopb0: r.u16(56),
    cpu_mhz: r.u16(58),
    cmd: r.many('f32', 60, 3),
    mouth_deg: r.f32(72),
    grav,
    gyro_rad: r.many('f32', 88, 3),
    position: r.many('i16', 100, 15),
    speed: r.many('i16', 130, 15),
    accel_raw: r.many('i16', 160, 3),
    gyro_raw: r.many('i16', 166, 3),
    goals: r.many('u16', 172, 15),
    weights: r.u8(202),
    eopb0_result: r.u8(203),
    // 后 6 个固定为 0 的观测量不发，补上，和 Python 一样
    obs: [...r.many('f32', 204, 55), 0, 0, 0, 0, 0, 0],
    action: r.many('f32', 424, 14),
    tilt_deg: tiltOf(grav),
  };
}
