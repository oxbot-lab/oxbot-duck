// SWITCHES（10）的字节：每个位置上的动作的开关在遥控器的哪个通道。duck-onboard docs/protocol.md 的 SWITCHES 一节，
// 请求不带数据是读；15 个字节是保存，存进片外 Flash 成功才换用。
// 开关跟着模型走：位置 0–14 每格是这个位置上的模型的开关（0 是没有；空位置、走路模型总是 0）。
// 没有按位置的默认，存的次数不限。遥控器页（换开关）和模型页（从模型库装完配上推荐的开关）都用这里。

import { Reader } from './bytes';
import { ProtocolError } from './errors';
import { MODEL_SLOTS } from './status';

export const SWITCHES_SIZE = 2 + MODEL_SLOTS + 2;
/** 回复的版本（偏移 0） */
export const SWITCHES_VERSION = 1;

/** 键名和值与 duck-onboard tools/onboard.py 的 decode_switches() 一样 */
export interface SwitchesInfo {
  version: number;
  /** 动作的设置从哪来：0 没存过，1 保存的，2 保存的坏了，3 片外 Flash 读不了 */
  source: number;
  /** 位置 0–14 上的模型的通道号，0 是没有开关 */
  channels: number[];
  allowed_mask: number;
  /** 能用的通道号，从小到大 */
  allowed: number[];
}

export function decodeSwitches(bytes: Uint8Array): SwitchesInfo {
  // 至少这么长（以后的固件在末尾加东西，这里照样解得出认识的部分，test/protocol/longerReplies.test.ts）
  if (bytes.length < SWITCHES_SIZE || bytes[0] !== SWITCHES_VERSION) {
    throw new ProtocolError(`unsupported SWITCHES reply: version ${bytes[0]}, ${bytes.length} bytes`);
  }
  const r = new Reader(bytes);
  const mask = r.u16(2 + MODEL_SLOTS);
  return {
    version: r.u8(0),
    source: r.u8(1),
    channels: Array.from({ length: MODEL_SLOTS }, (_, i) => r.u8(2 + i)),
    allowed_mask: mask,
    allowed: Array.from({ length: 16 }, (_, i) => i + 1).filter((n) => (mask >> (n - 1)) & 1),
  };
}

export const switchesRequest = {
  read: () => new Uint8Array(0),
  /** 15 个字节，按位置；短了的当 0 */
  save: (choice: readonly number[]) => Uint8Array.from({ length: MODEL_SLOTS }, (_, slot) => choice[slot] ?? 0),
};
