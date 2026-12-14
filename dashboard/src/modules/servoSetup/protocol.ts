// HD1910M 的寄存器（31–32 为位置偏移寄存器）。
// 当前位置 = (原始值 − 偏移) mod 4096，偏移是 0–4095 的无符号数；改 ID、偏移之前要把 55 写 0 解锁。

import { JOINTS } from '../../protocol/joints';

/** 地址 0–4：HD1910M、固件 3.46 */
export const IDENTITY = [3, 46, 0, 10, 31] as const;

/** 回中以后的读数（2026-11-16 定的，飞特的习惯；机器鸭别的工具按 2047） */
export const CENTER = 2048;
export const COUNTS = 4096;
/** 写完偏移读回的位置离 CENTER 多远算对：舵机没上力，手碰一下会差几个计数 */
export const CENTER_TOLERANCE = 8;

export const SCAN_IDS = Array.from({ length: 254 }, (_, i) => i);
/** 扫描时每个 ID 等多久；舵机的回复延迟是 0（地址 6），在的话不到 1 ms 就回 */
export const SCAN_TIMEOUT_MS = 5;
export const READ_TIMEOUT_MS = 10;
/** 改完 ID 等多久再读（servo_configurator 等 100 ms） */
export const AFTER_ID_WRITE_MS = 100;

/** 机器鸭的关节编号（同官方 microduck）：20–24 左腿、10–14 右腿、30–34 头颈，34 是嘴 */
export const DUCK_IDS = JOINTS.map((j) => j.id);

/** 全身回中的采样同 duck-onboard 板上关节标定（calib.h CALIB_JOINT_SAMPLES、CALIB_JOINT_PERIOD_MS、CALIB_STILL_COUNTS） */
export const DUCK_SAMPLES = 20;
export const DUCK_SAMPLE_PERIOD_MS = 50;
export const STILL_COUNTS = 12;

export interface ServoDetails {
  id: number;
  identity: number[];
  supported: boolean;
  offset: number;
  torque: number;
  lock: number;
  /** 当前位置；读数不在 0–4095（符号位）时是 null */
  position: number | null;
  voltage: number;
  temperature: number;
}

const u16 = (b: Uint8Array, o = 0) => b[o]! | (b[o + 1]! << 8);

export function decodePosition(bytes: Uint8Array): number | null {
  const v = u16(bytes);
  return v & 0x8000 || v >= COUNTS ? null : v;
}

export function decodeOffset(bytes: Uint8Array): number {
  return u16(bytes);
}

export const offsetBytes = (offset: number): number[] => [offset & 0xff, offset >> 8];

/** 写进去以后当前读数变成 CENTER 的偏移 */
export function offsetForCenter(position: number, offset: number): number {
  return (((position + offset - CENTER) % COUNTS) + COUNTS) % COUNTS;
}

export const isSupported = (identity: ArrayLike<number>): boolean => IDENTITY.every((v, i) => identity[i] === v);

/** 舵机口上的编号和机器鸭的 15 个关节比：缺哪些、多哪些 */
export function duckBusMismatch(found: readonly number[]): { missing: number[]; extra: number[] } {
  return { missing: DUCK_IDS.filter((id) => !found.includes(id)), extra: found.filter((id) => !DUCK_IDS.includes(id)) };
}

/** 一个关节的几次读数：按第一次展开（跨过 0/4095 也连续），中位数取排序后第 n/2 个（同板上标定），散布是最大减最小 */
export function settle(readings: readonly number[]): { median: number; spread: number } {
  const first = readings[0]!;
  const half = COUNTS / 2;
  const sorted = readings.map((r) => first + ((((r - first) % COUNTS) + COUNTS + half) % COUNTS) - half).sort((a, b) => a - b);
  return { median: ((sorted[sorted.length >> 1]! % COUNTS) + COUNTS) % COUNTS, spread: sorted[sorted.length - 1]! - sorted[0]! };
}
