// INFO 的解码：板上是什么固件、哪只机器鸭、有哪些命令（docs/protocol.md 的 INFO）。
// 连上以后先读这一条：页面能不能用看它的命令表，不用再发命令试探。
//
// 回复是 40 字节的头加命令表。头有多长、表有几格都写在回复里（偏移 1、2）：以后固件的头变长、表变长，这里照样解得出认识的部分。
// 里面的东西这次开机里都不变、三个口读到的一样：谁在用舵机看 STATUS，不在这里。
// 字段名和 duck-onboard tools/servo_bridge.py 的 decode_info() 一样（下划线命名），测试拿 Python 的输出逐字段比对。

import { Reader, toHex } from './bytes';
import { ProtocolError } from './errors';

/** 现在这一版的头有多长；以后的固件可以更长 */
export const INFO_HEAD_BYTES = 40;
/**
 * 只认这一版。6：内容和 5 一样，失败的原因重新编号。5：命令表按新的命令号排。4：偏移 3 是这次开机的复位标志，没有租约，头短了 4 字节；3 起失败的回复是"类别 + 原因"。
 * 连上先读 INFO，版本对不上就知道固件和网页不是一套（连接页按"板上不是机器鸭固件"提示重刷）。
 */
export const INFO_VERSION = 1; // 第一个版本发出去以前所有命令都是 1

export interface DuckInfo {
  info_version: number;
  /** 固件版本，和 BUILD_INFO 的 version= 一样：1.2.3，开发版是 1.2.3-dev */
  firmware: string;
  /** 提交号的前 8 位十六进制；不是从 git 编的是空字符串 */
  commit: string;
  /** 编的时候有没提交的改动 */
  dirty: boolean;
  /** 芯片的序列号，24 位十六进制大写：和 USB 设备的序列号是同一个 */
  serial: string;
  /** 板子的名字（固件的编译开关 TARGET） */
  board: string;
  /** 这次开机的复位标志（ResetFlag 的位）：板子为什么开机，概览页显示 */
  reset_flags: number;
  /** 命令表：命令号 -> 这条命令的版本，只有板子有的命令 */
  commands: Readonly<Record<number, number>>;
}

export function decodeInfo(bytes: Uint8Array): DuckInfo {
  if (bytes.length < 3 || bytes[0] !== INFO_VERSION) {
    throw new ProtocolError(`unsupported INFO reply (version ${bytes[0] ?? 'missing'}, expected ${INFO_VERSION})`);
  }
  const head = bytes[1]!;
  const count = bytes[2]!;
  if (head < INFO_HEAD_BYTES || bytes.length < head + count) {
    throw new ProtocolError(`INFO reply is ${bytes.length} bytes, shorter than its head (${head}) and command table (${count})`);
  }
  const r = new Reader(bytes);
  const resetFlags = r.u8(3);
  if (resetFlags & 0x03) {
    throw new ProtocolError(`INFO reset flags 0x${resetFlags.toString(16)} use bits 0 or 1`);
  }
  const build = r.u8(7);
  const commit = bytes.subarray(8, 12);
  const name = bytes.subarray(24, 40);
  const end = name.indexOf(0);
  const commands: Record<number, number> = {};
  for (let n = 0; n < count; n++) {
    const version = bytes[head + n]!;
    if (version !== 0) {
      commands[n] = version;
    }
  }
  return {
    info_version: bytes[0]!,
    firmware: `${r.u8(4)}.${r.u8(5)}.${r.u8(6)}${build & 1 ? '-dev' : ''}`,
    commit: commit.some((b) => b !== 0) ? toHex(commit) : '',
    dirty: !!(build & 2),
    serial: toHex(bytes.subarray(12, 24)).toUpperCase(),
    board: String.fromCharCode(...name.subarray(0, end < 0 ? name.length : end)),
    reset_flags: resetFlags,
    commands,
  };
}

/** 这条命令在板上的版本；板子没有是 0 */
export const commandVersion = (info: DuckInfo, opcode: number): number => info.commands[opcode] ?? 0;
