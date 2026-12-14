// SERVO_INFO：15 个舵机寄存器 56～70 的原始字节，duck-onboard docs/protocol.md。
// 解码和 duck-onboard tools/onboard.py 的 decode_servo_info() 一样；寄存器含义来自飞特的寄存器表，
// 这批舵机的型号没核对过，电流只给原始值。

import { Reader } from '../../protocol/bytes';
import { ProtocolError } from '../../protocol/errors';

const FIRST_REGISTER = 56;
const ENTRY = 17;
/** 每度多少个计数 */
export const COUNTS_PER_DEG = 4095 / 360;

export const ServoResult = { OK: 0, NO_REPLY: 1, BAD_PACKET: 2, BUS_ERROR: 3 } as const;

// ---------- 最近一次舵机读写失败时的电池：BUS_DIAGNOSTICS 的最后 8 字节（duck-onboard docs/protocol.md 6.8） ----------
// 前面的寄存器配置器不用。键和 duck-onboard tools/servo_bridge.py 的 bus_diagnostics() 里 servo_fault 的一样。

export interface ServoFault {
  /** 开机后多少 ms */
  at_ms: number;
  /** 那时的电池电压，mV；那时没有读数是 null */
  battery_mv: number | null;
  /** 失败前 256 ms 里最低的电池电压，mV */
  lowest_mv_256ms_before: number | null;
}

/** 这次开机没失败过是 null */
export function decodeServoFault(bytes: Uint8Array): ServoFault | null {
  if (bytes.length !== 79 || bytes[0] !== 1) throw new ProtocolError('Unsupported BUS_DIAGNOSTICS reply');
  const r = new Reader(bytes);
  const at = r.u32(71);
  if (at === 0xffffffff) return null;
  const mv = (offset: number) => (r.u16(offset) === 0xffff ? null : r.u16(offset));
  return { at_ms: at, battery_mv: mv(75), lowest_mv_256ms_before: mv(77) };
}

export interface ServoReading {
  id: number;
  result: number;
  position?: number;
  deg_off_2047?: number;
  speed?: number;
  load_percent?: number;
  voltage_v?: number;
  temperature_c?: number;
  status?: number;
  current_raw?: number;
}

/** 位置、速度：第 15 位是符号位（符号加数值，不是补码） */
const signMagnitude = (v: number): number => (v & 0x8000 ? -(v & 0x7fff) : v);

export function decodeServoInfo(bytes: Uint8Array): ServoReading[] {
  const count = bytes[1] ?? 0;
  // 至少这么长：末尾多出来的（以后加的字段）先不认，只读 count 颗舵机
  const end = 2 + ENTRY * count;
  if (bytes.length < 2 || bytes[0] !== 1 || bytes.length < end) {
    throw new ProtocolError('unsupported SERVO_INFO version or length');
  }
  const r = new Reader(bytes);
  const rows: ServoReading[] = [];
  for (let o = 2; o < end; o += ENTRY) {
    const row: ServoReading = { id: r.u8(o), result: r.u8(o + 1) };
    if (row.result === ServoResult.OK) {
      const reg = (address: number) => o + 2 + address - FIRST_REGISTER;
      const position = signMagnitude(r.u16(reg(56)));
      const load = r.u16(reg(60));
      Object.assign(row, {
        position,
        deg_off_2047: (position - 2047) / COUNTS_PER_DEG,
        speed: signMagnitude(r.u16(reg(58))),
        load_percent: ((load & 0x400 ? -1 : 1) * (load & 0x3ff)) / 10,
        voltage_v: r.u8(reg(62)) / 10,
        temperature_c: r.u8(reg(63)),
        status: r.u8(reg(65)),
        current_raw: r.u16(reg(69)),
      });
    }
    rows.push(row);
  }
  return rows;
}

// ---------- 这次开机的复位标志：INFO 的偏移 3 ----------

/** 复位标志的各位（include/bridge.h BRIDGE_RESET_*），从最具体的往下排：复位脚的那一位大多数内部复位也会带上 */
export const RESET_FLAGS = [
  [0x80, 'lowPower'],
  [0x40, 'windowWatchdog'],
  [0x20, 'watchdog'],
  [0x10, 'software'],
  [0x08, 'power'],
  [0x04, 'pin'],
] as const;
export type ResetCause = (typeof RESET_FLAGS)[number][1] | 'none';

/** 主要原因：置位的最具体那一位 */
export const resetCause = (flags: number): ResetCause => RESET_FLAGS.find(([bit]) => flags & bit)?.[1] ?? 'none';
