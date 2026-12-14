// 遥控器模块的协议：换开关（SWITCHES）。字节在核心的 src/protocol/switches.ts（模型页装完动作也要设开关），
// 这里是遥控器页自己用的：固定用途的通道、开关的门槛，和对一组选择的处理、检查。
// 开关跟着模型走；哪个位置是什么动作看模型页（MODELS），这里只管通道。

import { MODEL_SLOTS, WALK_SLOT } from '../../protocol/status';
import type { SwitchesInfo } from '../../protocol/switches';

export { decodeSwitches, SWITCHES_SIZE, SWITCHES_VERSION, switchesRequest } from '../../protocol/switches';
export type { SwitchesInfo } from '../../protocol/switches';
export { MODEL_SLOTS, WALK_SLOT };

/** 每个位置的通道号，按位置 0–14；0 是没有开关 */
export type SwitchChoice = readonly number[];

/** 固定用途、不能选的通道：CH1 横移、CH2 前后、CH4 转向、CH5 上力、CH8 嘴（CH3 不用，也不能选） */
export const FIXED_CHANNELS = { 1: 'sideways', 2: 'forward', 4: 'turn', 5: 'power', 8: 'mouth' } as const;

/** 开关算"开"的门槛，微秒（src/walker.c RC_SWITCH_UP） */
export const SWITCH_UP_US = 1700;

/** 这个位置的开关用的通道；0 是没有 */
export const channelOf = (choice: SwitchChoice, slot: number): number => choice[slot] ?? 0;

export const currentSwitches = (info: SwitchesInfo): SwitchChoice => info.channels;

/** 换掉一个位置的通道 */
export const withChannel = (choice: SwitchChoice, slot: number, channel: number): SwitchChoice =>
  Array.from({ length: MODEL_SLOTS }, (_, i) => (i === slot ? channel : channelOf(choice, i)));

/** 板子会拒绝的选择：notAllowed 有通道不能用（或者给了走路模型），same 有两个开关用了同一个通道 */
export function choiceProblem(choice: SwitchChoice, allowed: readonly number[]): 'notAllowed' | 'same' | null {
  const used = Array.from({ length: MODEL_SLOTS }, (_, slot) => channelOf(choice, slot));
  if (used[WALK_SLOT] !== 0 || used.some((n) => n !== 0 && !allowed.includes(n))) {
    return 'notAllowed';
  }
  const set = used.filter((n) => n !== 0);
  if (new Set(set).size !== set.length) {
    return 'same';
  }
  return null;
}
