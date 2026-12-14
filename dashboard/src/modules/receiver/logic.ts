// 遥控器页上的判断：对频走到哪一步怎么显示、每个通道是干什么的、链路统计算不算旧；
// 换开关时读不到设置是为什么、保存的结果怎么提示、选的和板子上的有没有不同。纯函数，Node 里能测。

import type { MessageKey } from '../../i18n';
import { Reply, Why } from '../../protocol/commands';
import type { BoardReason, Failure } from '../../protocol/errors';
import { failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import type { RcSnapshot } from '../../protocol/rc';
import type { BindError, BindState } from './flow';
import type { SwitchChoice, SwitchesInfo } from './protocol';
import { channelOf, currentSwitches, FIXED_CHANNELS, MODEL_SLOTS, withChannel } from './protocol';
import type { ReceiverKey } from './strings';

/** 正在对频：发命令、等链路断、等遥控器 */
export const isBinding = (s: BindState): boolean => s.phase === 'sending' || s.phase === 'waitingDrop' || s.phase === 'binding';

export type StepState = 'pending' | 'active' | 'done' | 'failed';

/** 板子直接拒绝的错误：命令没发出去 */
const SEND_ERRORS: readonly BindError[] = ['refused', 'other'];

/** 对频的三步（发命令、链路断开、遥控器连上）各显示成什么样 */
export function stepState(s: BindState, step: 'send' | 'drop' | 'remote'): StepState {
  if (step === 'send') {
    return s.phase === 'sending' ? 'active' : s.phase === 'failed' && SEND_ERRORS.includes(s.error) ? 'failed' : 'done';
  }
  switch (s.phase) {
    case 'waitingDrop':
      return step === 'drop' ? 'active' : 'pending';
    case 'binding':
      return step === 'drop' ? 'done' : 'active';
    case 'done':
      return 'done';
    case 'failed':
      if (s.error === 'noDrop') {
        return step === 'drop' ? 'failed' : 'pending';
      }
      if (s.error === 'noRemote') {
        return step === 'drop' ? 'done' : 'failed';
      }
      return 'pending';
    default:
      return 'pending';
  }
}

/** 一个通道是干什么的：固定用途（词条的键），或者某个位置的动作的开关 */
export type ChannelRole = { key: MessageKey } | { slot: number };

/**
 * 每个通道是干什么的：固定用途的几个，加上 SWITCHES 读到的动作开关（只标 hasAction 说装着动作的位置）。
 * 读不了 SWITCHES 时 info 是 undefined，只标固定用途的。
 */
export function channelRoles(info: SwitchesInfo | undefined, hasAction: (slot: number) => boolean): Record<number, ChannelRole> {
  const roles: Record<number, ChannelRole> = {};
  for (const [ch, role] of Object.entries(FIXED_CHANNELS)) {
    roles[Number(ch)] = { key: `remote.${role}` as MessageKey };
  }
  info?.channels.forEach((ch, slot) => {
    if (ch !== 0 && hasAction(slot)) {
      roles[ch] = { slot };
    }
  });
  return roles;
}

/** 有链路、但链路统计超过 1 秒没更新：返回多少秒，页面提示"可能断了"；不旧是 null */
export function staleSeconds(rc: RcSnapshot | null): number | null {
  return rc?.has_link && rc.link_age_ms !== null && rc.link_age_ms > 1000 ? rc.link_age_ms / 1000 : null;
}

// ---------- 换开关 ----------

/**
 * "按推荐填"：列出的几个动作，模型库给它推荐了开关的（recommended(slot) 不是 0），推荐的通道没被别的动作用着就换成它；
 * 别的位置不动。用户可以再改，保存才算数。
 */
export function fillRecommended(choice: SwitchChoice, slots: readonly number[], recommended: (slot: number) => number): SwitchChoice {
  let next = choice;
  for (const slot of slots) {
    const want = recommended(slot);
    const used = Array.from({ length: MODEL_SLOTS }, (_, other) => other).some((other) => other !== slot && channelOf(next, other) === want);
    if (want !== 0 && !used) {
      next = withChannel(next, slot, want);
    }
  }
  return next;
}

export interface SwitchesNote {
  tone: 'ok' | 'warn' | 'error';
  key: ReceiverKey;
  vars?: Record<string, string | number>;
  /** 板子回的失败：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

/** 读不到开关设置：板子没有这条命令（noControls）、板子说了为什么（reason）、别的（连接断了） */
export function readFailure(error: unknown): { key: ReceiverKey; reason?: BoardReason } {
  if (!(error instanceof ReplyError)) {
    return { key: 'controls.readError' };
  }
  return error.status === Reply.NO_COMMAND ? { key: 'controls.readFailed' } : { key: 'controls.readRefused', reason: reasonOf(error) };
}

/**
 * 保存的结果 → 提示。板子回了设置就是存上了；没存上回的是失败，按原因说：
 * 上着力、片外 Flash 在忙、保存次数用完是"现在不行"（warn），片外 Flash 出错等是"没成"（error）。
 */
export function saveNote(reply: SwitchesInfo | undefined, error: unknown): SwitchesNote | null {
  if (reply) {
    return { tone: 'ok', key: 'controls.saved' };
  }
  if (!error) {
    return null;
  }
  if (!(error instanceof ReplyError)) {
    return { tone: 'error', key: 'controls.error', failure: failureOf(error) };
  }
  if (error.why === Why.VALUE) {
    return { tone: 'error', key: 'controlsProblem.notAllowed' };
  }
  return { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'controls.failed', reason: reasonOf(error) };
}

/** 选的通道和板子上现在的有没有不同（有才能保存、才显示"撤销"） */
export function isChanged(info: SwitchesInfo, choice: SwitchChoice): boolean {
  const current = currentSwitches(info);
  return Array.from({ length: MODEL_SLOTS }, (_, slot) => slot).some((slot) => channelOf(choice, slot) !== channelOf(current, slot));
}

/**
 * 页面上真正用的选择：只有装着手动动作的位置（shown）才有开关；别的位置（空着的、摔倒以后做的、走路）留着的通道
 * 一律当 0，保存时一起清掉。不这样的话，删掉一个动作以后它的通道还占着，别的动作选不了它，页面上又看不到是谁占着。
 */
export function visibleChoice(choice: SwitchChoice, shown: readonly number[]): SwitchChoice {
  return Array.from({ length: MODEL_SLOTS }, (_, slot) => (shown.includes(slot) ? channelOf(choice, slot) : 0));
}

/** 板子上留在没显示的位置上的通道（保存时会清掉的），从小到大 */
export function hiddenChannels(info: SwitchesInfo, shown: readonly number[]): number[] {
  return currentSwitches(info)
    .map((ch, slot) => (shown.includes(slot) ? 0 : ch))
    .filter((ch) => ch !== 0)
    .sort((a, b) => a - b);
}
