// 对频的进度。放在仓库里：对频要等遥控器，最长一分多钟，切到别的页再回来进度还在，也接着判断。
// 怎么判断成没成功在 flow.ts（nextBindState），这里只管发命令、隔一会儿看一次最新的 RC、把结果记下来。

import type { DuckConnection, DuckState } from '../../services';
import { sessionScoped } from '../../services/sessionScoped';
import type { BindState } from './flow';
import { nextBindState, sendFailure, sendRxBind } from './flow';
import { isBinding } from './logic';

interface BindStore {
  /** 下面的进度是哪次连接上的 */
  sessionId: number | null;
  state: BindState;
}

const IDLE: BindState = { phase: 'idle' };

const scoped = sessionScoped<BindStore>({ sessionId: null, state: IDLE });

export const useBind = scoped.use;

/** 页面看到的进度：不是这次连接的就当没对过频 */
export const bindViewOf = (s: BindStore, sessionId: number): BindState => scoped.view(s, sessionId).state;

/** 对频要的东西：这次连接、它的编号、板子数据的仓库（读最新的 RC）。测试可以换时钟、看得快一点 */
export interface BindTarget {
  session: Pick<DuckConnection, 'request' | 'want'>;
  sessionId: number;
  duck: { getState(): Pick<DuckState, 'sessionId' | 'rc'> };
  now?: () => number;
  /** 多久看一次 RC；默认 0.25 秒 */
  everyMs?: number;
}

function set(sessionId: number, state: BindState): void {
  scoped.patch(sessionId, { state });
}

/**
 * 对频：发 RX_BIND，然后每 0.25 秒拿最新的 RC 走一步，直到成功或失败。
 * 等的时候自己登记要读遥控通道：用户切到别的页，RC 照样在读，判断不会因为没数据而超时。换了连接就不再看。
 */
export async function startBind(t: BindTarget): Promise<void> {
  const s = useBind.getState();
  if (s.sessionId === t.sessionId && isBinding(s.state)) {
    return;
  }
  const now = t.now ?? (() => performance.now());
  scoped.start(t.sessionId, { state: { phase: 'sending' } });
  try {
    await sendRxBind(t.session);
  } catch (error) {
    set(t.sessionId, sendFailure(error));
    return;
  }
  set(t.sessionId, { phase: 'waitingDrop', since: now() });

  const stopRc = t.session.want('rc');
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      const duck = t.duck.getState();
      const current = useBind.getState();
      if (duck.sessionId !== t.sessionId || current.sessionId !== t.sessionId) {
        finish();
        return;
      }
      const next = nextBindState(current.state, duck.rc, now());
      if (next !== current.state) {
        set(t.sessionId, next);
      }
      if (!isBinding(next)) {
        finish();
      }
    }, t.everyMs ?? 250);
    function finish() {
      clearInterval(timer);
      stopRc();
      resolve();
    }
  });
}
