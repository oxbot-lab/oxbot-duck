// GPS 插座页上的判断：读不到设置是为什么、保存的结果怎么提示、选的和保存的有没有不同、是不是还等着重启。纯函数，Node 里能测。

import { Reply, Why } from '../../protocol/commands';
import type { BoardReason, Failure } from '../../protocol/errors';
import { failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import type { AuxPortInfo, PortChoice } from './protocol';
import { inUse, sameChoice, savedChoice } from './protocol';
import type { AuxPortKey } from './strings';

export interface AuxPortNote {
  tone: 'ok' | 'warn' | 'error';
  key: AuxPortKey;
  vars?: Record<string, string | number>;
  /** 板子回的失败：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

/** 读不到设置：板子没有这条命令、板子说了为什么（reason）、别的（连接断了） */
export function readFailure(error: unknown): { key: AuxPortKey; reason?: BoardReason } {
  if (!(error instanceof ReplyError)) {
    return { key: 'port.readError' };
  }
  return error.status === Reply.NO_COMMAND ? { key: 'port.readFailed' } : { key: 'port.readRefused', reason: reasonOf(error) };
}

/** 保存了、板子还没重启：保存的和现在用的不一样 */
export const waitsForRestart = (info: AuxPortInfo): boolean => !sameChoice(savedChoice(info), inUse(info));

/** 选的和板子上保存的有没有不同（有才能保存、才显示"撤销"） */
export const isChanged = (info: AuxPortInfo, choice: PortChoice): boolean => !sameChoice(choice, savedChoice(info));

/**
 * 保存的结果 → 提示。板子回了设置就是存上了；没存上回的是失败，按原因说：
 * 上着力、片外 Flash 在忙、保存次数用完是"现在不行"（warn），片外 Flash 出错等是"没成"（error）。
 */
export function saveNote(reply: AuxPortInfo | undefined, error: unknown): AuxPortNote | null {
  if (reply) {
    return waitsForRestart(reply) ? { tone: 'ok', key: 'port.saved' } : { tone: 'ok', key: 'port.savedSame' };
  }
  if (!error) {
    return null;
  }
  if (!(error instanceof ReplyError)) {
    return { tone: 'error', key: 'port.error', failure: failureOf(error) };
  }
  if (error.why === Why.VALUE) {
    return { tone: 'error', key: 'port.refused' };
  }
  return { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'port.failed', reason: reasonOf(error) };
}
