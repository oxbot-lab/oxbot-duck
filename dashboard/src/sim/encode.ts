// 模拟板子用的打包：把数值按固件的格式写成字节（INFO、STATUS、DEBUG、RC 照各自解码那边的版本，CALIBRATE 的"读正在用的"）。模块自己的命令在模块的 sim.ts 里打包。
// 和 src/protocol 的解码互为反函数，test/sim/encode.test.ts 用来回转换核对。

import { fromHex } from '../protocol/bytes';
import type { DuckInfo } from '../protocol/info';
import { INFO_HEAD_BYTES, INFO_VERSION } from '../protocol/info';
import type { DuckDebug } from '../protocol/debug';
import { DEBUG_BYTES, DEBUG_VERSION } from '../protocol/debug';
import type { DuckStatus } from '../protocol/status';
import { STATUS_BYTES, STATUS_VERSION } from '../protocol/status';
import { RC_VERSION } from '../protocol/rc';

export class Writer {
  readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(size: number) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  u8(o: number, v: number) { this.view.setUint8(o, v); }
  i8(o: number, v: number) { this.view.setInt8(o, v); }
  u16(o: number, v: number) { this.view.setUint16(o, v, true); }
  i16(o: number, v: number) { this.view.setInt16(o, v, true); }
  u32(o: number, v: number) { this.view.setUint32(o, v >>> 0, true); }
  f32(o: number, v: number) { this.view.setFloat32(o, v, true); }
  many(kind: 'i16' | 'u16' | 'f32', o: number, values: readonly number[]) {
    const size = kind === 'f32' ? 4 : 2;
    values.forEach((v, i) => this[kind](o + size * i, v));
  }
}

export type SimStatus = Omit<DuckStatus, 'version' | 'tilt_deg'>;

const flagsByte = (s: Pick<DuckStatus, 'ready' | 'rc_valid' | 'switch_on' | 'imu_valid' | 'stored_calibration' | 'calibration_problem'>): number =>
  (s.ready ? 1 : 0) | (s.rc_valid ? 2 : 0) | (s.switch_on ? 4 : 0) | (s.imu_valid ? 8 : 0) |
  (s.stored_calibration ? 16 : 0) | (s.calibration_problem ? 32 : 0);

/** STATUS，102 字节。DRIVE 的回复也是它 */
export function encodeStatus(s: SimStatus): Uint8Array {
  const w = new Writer(STATUS_BYTES);
  w.u8(0, STATUS_VERSION);
  w.u8(1, s.state);
  w.u8(2, s.last_stop);
  w.u8(3, flagsByte(s));
  w.u8(4, s.bus_user);
  w.u8(5, s.action_slot);
  s.model_status.forEach((v, slot) => w.u8(6 + (slot >> 1), w.bytes[6 + (slot >> 1)]! | ((v & 0x0f) << ((slot & 1) * 4))));
  w.many('i16', 14, s.position);
  w.u32(44, s.now_ms);
  w.u32(48, s.rc_age_ms ?? 0xffffffff);
  w.u32(52, s.lost_replies);
  w.u32(56, s.write_errors);
  w.many('f32', 60, s.cmd);
  w.f32(72, s.mouth_deg);
  w.many('f32', 76, s.grav);
  w.many('f32', 88, s.gyro_rad);
  w.u16(100, s.battery_mv ?? 0xffff);
  return w.bytes;
}

export type SimDebug = Omit<DuckDebug, 'version' | 'tilt_deg'>;

/** DEBUG，480 字节 */
export function encodeDebug(d: SimDebug): Uint8Array {
  const w = new Writer(DEBUG_BYTES);
  w.u8(0, DEBUG_VERSION);
  w.u8(1, d.state);
  w.u8(2, d.last_stop);
  w.u8(3, flagsByte(d));
  w.u32(4, d.now_ms);
  w.u32(8, d.steps);
  w.u32(12, d.policy_steps);
  w.u32(16, d.lost_replies);
  w.u32(20, d.write_errors);
  w.u32(24, d.rc_age_ms ?? 0xffffffff);
  w.u32(28, d.policy_cycles);
  w.u32(32, d.policy_cycles_max);
  w.f32(36, d.selftest_error);
  w.u32(40, d.selftest_cycles);
  w.u32(44, parseInt(d.model_sha, 16));
  w.u32(48, parseInt(d.imu_sha, 16));
  w.u32(52, d.joint_calibration_date);
  w.u16(56, d.eopb0);
  w.u16(58, d.cpu_mhz);
  w.many('f32', 60, d.cmd);
  w.f32(72, d.mouth_deg);
  w.many('f32', 76, d.grav);
  w.many('f32', 88, d.gyro_rad);
  w.many('i16', 100, d.position);
  w.many('i16', 130, d.speed);
  w.many('i16', 160, d.accel_raw);
  w.many('i16', 166, d.gyro_raw);
  w.many('u16', 172, d.goals);
  w.u8(202, d.weights);
  w.u8(203, d.eopb0_result);
  w.many('f32', 204, d.obs.slice(0, 55));
  w.many('f32', 424, d.action.slice(0, 14));
  return w.bytes;
}

export interface SimRc {
  channels: number[] | null;
  channelsAgeMs: number;
  /** 上行 RSSI 两根天线、上行 LQ、上行 SNR、发射功率、下行 RSSI、下行 LQ…，原样 10 字节 */
  link: number[] | null;
  linkAgeMs: number;
  frames: number;
}

/** RC，64 字节（没有保留字节） */
export function encodeRc(rc: SimRc): Uint8Array {
  const w = new Writer(64);
  w.u8(0, RC_VERSION);
  w.u8(1, (rc.channels ? 1 : 0) | (rc.link ? 2 : 0));
  w.u32(2, rc.channels ? rc.channelsAgeMs : 0xffffffff);
  w.u32(6, rc.link ? rc.linkAgeMs : 0xffffffff);
  w.u32(10, rc.frames);
  rc.link?.forEach((v, i) => w.u8(22 + i, v & 0xff));
  if (rc.channels) {
    w.many('u16', 32, rc.channels);
  }
  return w.bytes;
}

export interface SimJointCalibration {
  id: number;
  sign: number;
  zero: number;
  lo: number;
  hi: number;
}

/**
 * CALIBRATE"读 0：正在用的"的回复：21 字节的头，177 字节的标定块（关节按给的顺序，IMU 安装角是单位阵）。
 * 标定模块的模拟板子回答 CALIBRATE 的全部；没装它时模拟板子自己回答这一种，连接要的关节表从这里来（protocol/calibration.ts）。
 */
export function encodeJointTable(date: number, joints: readonly SimJointCalibration[]): Uint8Array {
  const w = new Writer(21 + 177);
  w.u8(0, 1); // 头：CALIBRATE 的版本（第一个版本发出去以前都是 1），没有采样，别的字段都是 0
  const b = 21;
  w.u8(b, 3); // 关节和 IMU 都有
  w.u32(b + 1, date);
  joints.forEach((j, k) => {
    const o = b + 9 + 8 * k;
    w.u8(o, j.id);
    w.i8(o + 1, j.sign);
    w.u16(o + 2, j.zero);
    w.u16(o + 4, j.lo);
    w.u16(o + 6, j.hi);
  });
  [1, 0, 0, 0, 1, 0, 0, 0, 1].forEach((v, i) => w.f32(b + 129 + 4 * i, v));
  return w.bytes;
}

/** INFO：40 字节的头（偏移 3 是这次开机的复位标志），后面接命令表（表的格数是最大的命令号加 1） */
export function encodeInfo(info: Omit<DuckInfo, 'info_version'>): Uint8Array {
  const numbers = Object.keys(info.commands).map(Number);
  const count = numbers.length ? Math.max(...numbers) + 1 : 0;
  const w = new Writer(INFO_HEAD_BYTES + count);
  const [version, suffix] = info.firmware.split('-');
  w.u8(0, INFO_VERSION);
  w.u8(1, INFO_HEAD_BYTES);
  w.u8(2, count);
  w.u8(3, info.reset_flags);
  version!.split('.').forEach((n, i) => w.u8(4 + i, Number(n)));
  w.u8(7, (suffix === 'dev' ? 1 : 0) | (info.dirty ? 2 : 0));
  w.bytes.set(fromHex(info.commit.padEnd(8, '0')), 8);
  w.bytes.set(fromHex(info.serial), 12);
  w.bytes.set(new TextEncoder().encode(info.board).subarray(0, 15), 24);
  for (const n of numbers) {
    w.u8(INFO_HEAD_BYTES + n, info.commands[n]!);
  }
  return w.bytes;
}
