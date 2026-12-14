// 对频（RX_BIND）：发命令，然后看 RC 的链路统计判断成没成功，和 duck-onboard tools/onboard.py rx-bind 一样：
// 接收机进入对频后收不到遥控器，链路统计的年龄一直变大（超过 1 秒算断了）；和遥控器连上后恢复更新（小于 0.5 秒算连上）。
// 板子回 OK 只表示 9 个字节发给了接收机，不表示接收机已经在对频。

import type { DuckConnection } from '../../services';
import { Op } from '../../protocol/commands';
import type { BoardReason } from '../../protocol/errors';
import { reasonOf, ReplyError } from '../../protocol/errors';
import type { RcSnapshot } from '../../protocol/rc';

/** 发出命令以后多久链路还没断，就当接收机没收到 */
const DROP_WITHIN_MS = 8000;
/** 接收机在对频以后，等遥控器多久（onboard.py 默认 60 秒） */
export const BIND_WITHIN_MS = 60000;
const DROPPED_AFTER_MS = 1000;
const BACK_WITHIN_MS = 500;

/** refused：板子回了失败，原因在 reason 里（上着力、没有接收机、命令没发到接收机……） */
export type BindError = 'refused' | 'noDrop' | 'noRemote' | 'other';

export type BindState =
  | { phase: 'idle' }
  | { phase: 'sending' }
  | { phase: 'waitingDrop'; since: number }
  | { phase: 'binding'; since: number }
  | { phase: 'done'; lq: number | null }
  | { phase: 'failed'; error: BindError; detail?: string; reason?: BoardReason };

/** 看了最新的 RC 以后走到哪一步；没变就原样返回 */
export function nextBindState(state: BindState, rc: RcSnapshot | null, now: number): BindState {
  if (state.phase === 'waitingDrop') {
    if (rc && (!rc.has_link || (rc.link_age_ms ?? 0) > DROPPED_AFTER_MS)) {
      return { phase: 'binding', since: now };
    }
    if (now - state.since > DROP_WITHIN_MS) {
      return { phase: 'failed', error: 'noDrop' };
    }
  } else if (state.phase === 'binding') {
    if (rc?.has_link && rc.link_age_ms !== null && rc.link_age_ms < BACK_WITHIN_MS) {
      return { phase: 'done', lq: rc.uplink_link_quality };
    }
    if (now - state.since > BIND_WITHIN_MS) {
      return { phase: 'failed', error: 'noRemote' };
    }
  }
  return state;
}

/** 对频命令没发成：板子回了失败就带上原因（页面按原因说），别的（连接断了）带上错误的文字 */
export function sendFailure(error: unknown): BindState {
  if (error instanceof ReplyError) {
    return { phase: 'failed', error: 'refused', reason: reasonOf(error) };
  }
  return { phase: 'failed', error: 'other', detail: String(error) };
}

/** 发 RX_BIND（不带数据）；回 OK 只表示命令发给了接收机，成没成功看之后的 RC */
export async function sendRxBind(link: Pick<DuckConnection, 'request'>): Promise<void> {
  await link.request(Op.RX_BIND);
}
