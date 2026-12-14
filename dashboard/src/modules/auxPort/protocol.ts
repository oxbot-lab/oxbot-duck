// GPS 插座模块的协议：AUX_PORT，板上 GPS 插座的串口（UART7）给谁用。
// duck-onboard docs/protocol.md 的 AUX_PORT 一节，三个口都能读、能改。
// 插座只有一个，三选一：不用、语音板、开发板（Radxa、树莓派等，走上位机协议，波特率从固件给的表里选）。
// 请求不带数据是读；5 个字节（用途、波特率 u32 小端）是保存。存进片外 Flash，板子重启以后才用。
// 回复：13 字节，后面接波特率表；没有保留字节，"从哪来"和开关通道是同一张表；保存次数不限。

import { Reader } from '../../protocol/bytes';
import { ProtocolError } from '../../protocol/errors';

/** 波特率表前面的固定部分 */
export const AUX_PORT_HEAD = 13;
/** 回复的版本（偏移 0） */
export const AUX_PORT_VERSION = 1; // 第一个版本发出去以前都是 1

/** 用途的编号（请求、回复、片外 Flash 里都是这几个） */
export const Role = { UNUSED: 1, AUDIO: 2, COMPUTER: 3 } as const;
export type RoleId = (typeof Role)[keyof typeof Role];
/** 页面上列出来的顺序：语音板（出厂就是它）、开发板、不用 */
export const ROLES: readonly RoleId[] = [Role.AUDIO, Role.COMPUTER, Role.UNUSED];

/** 没存过开发板的波特率时先填的那一档：表里有就用它 */
export const PREFERRED_BAUD = 1500000;

/** 键名和值与 duck-onboard tools/onboard.py 的 decode_aux_port() 一样 */
export interface AuxPortInfo {
  version: number;
  /** 现在的用途：这次开机用的 */
  role: number;
  /** 保存的用途：下一次开机用的 */
  saved_role: number;
  /** 现在的波特率；不是开发板时 0 */
  baud: number;
  /** 保存的波特率；不是开发板时 0 */
  saved_baud: number;
  /** 现在的用途从哪来：0 默认（开机时没有保存过的），1 保存的，2 保存的不合理、用默认，3 片外 Flash 读不了、用默认 */
  source: number;
  baud_count: number;
  /** 开发板可以选的波特率，从小到大 */
  bauds: number[];
}

export function decodeAuxPort(bytes: Uint8Array): AuxPortInfo {
  if (bytes.length < AUX_PORT_HEAD || bytes[0] !== AUX_PORT_VERSION) {
    throw new ProtocolError(`unsupported AUX_PORT reply: version ${bytes[0]}, ${bytes.length} bytes`);
  }
  const r = new Reader(bytes);
  const count = r.u8(12);
  // 至少这么长（以后的固件在末尾加东西，这里照样解得出认识的部分，test/protocol/longerReplies.test.ts）
  if (bytes.length < AUX_PORT_HEAD + 4 * count) {
    throw new ProtocolError(`AUX_PORT reply is ${bytes.length} bytes, expected at least ${AUX_PORT_HEAD + 4 * count}`);
  }
  return {
    version: r.u8(0),
    role: r.u8(1),
    saved_role: r.u8(2),
    source: r.u8(3),
    baud: r.u32(4),
    saved_baud: r.u32(8),
    baud_count: count,
    bauds: Array.from({ length: count }, (_, i) => r.u32(AUX_PORT_HEAD + 4 * i)),
  };
}

/** 用途，开发板再加波特率；另外两种用途波特率是 0 */
export interface PortChoice {
  role: number;
  baud: number;
}

export const auxPortRequest = {
  read: () => new Uint8Array(0),
  /** 5 个字节：用途、波特率（u32 小端）。不是开发板时波特率发 0 */
  save: (choice: PortChoice) => {
    const b = new Uint8Array(5);
    b[0] = choice.role;
    new DataView(b.buffer).setUint32(1, choice.role === Role.COMPUTER ? choice.baud : 0, true);
    return b;
  },
};

/** 现在用的（这次开机） */
export const inUse = (info: AuxPortInfo): PortChoice => ({ role: info.role, baud: info.baud });
/** 保存的（下一次开机） */
export const savedChoice = (info: AuxPortInfo): PortChoice => ({ role: info.saved_role, baud: info.saved_baud });

export const sameChoice = (a: PortChoice, b: PortChoice): boolean => a.role === b.role && a.baud === b.baud;

/** 换一种用途：开发板要带一个波特率（保存过的、不然 1.5 Mbaud、不然表里最快的），别的是 0 */
export function withRole(choice: PortChoice, role: number, info: AuxPortInfo): PortChoice {
  if (role !== Role.COMPUTER) {
    return { role, baud: 0 };
  }
  const kept = [choice.baud, info.saved_baud, info.baud, PREFERRED_BAUD].find((b) => info.bauds.includes(b));
  return { role, baud: kept ?? info.bauds[info.bauds.length - 1] ?? 0 };
}

/** 板子会拒绝的选择：role 用途不认识，baud 开发板的波特率不在表里 */
export function choiceProblem(choice: PortChoice, info: AuxPortInfo): 'role' | 'baud' | null {
  if (!ROLES.includes(choice.role as RoleId)) {
    return 'role';
  }
  if (choice.role === Role.COMPUTER && !info.bauds.includes(choice.baud)) {
    return 'baud';
  }
  return null;
}
