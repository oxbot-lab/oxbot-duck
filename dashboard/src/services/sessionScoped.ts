// 属于一次连接的状态（舵机设置的扫描结果、声音的音量、引导标定的进度、对频、控制……）：记着是哪次连接（sessionId）的。
// 几个模块原来各写一遍，写法还不一样，这里只写一次：
// - 页面看（view）：不是这次连接的就当是初始的；
// - 动作开始（start）：切到这次连接，换了连接就从初始的开始，再写进去；
// - 之后的结果（patch）：只写进同一次连接，旧连接上迟到的结果丢掉，不会把新连接的冲掉。
// 不用 React，模块的 store.ts 能用。

import type { StoreApi, UseBoundStore } from 'zustand';
import { create } from 'zustand';

export interface Scoped {
  /** 下面的状态是哪次连接的；还没有是 null */
  sessionId: number | null;
}

export interface SessionScoped<S extends Scoped> {
  /** 页面订阅（use(选择器)）；测试、动作里用 getState、setState */
  readonly use: UseBoundStore<StoreApi<S>>;
  /** 页面看到的状态：不是这次连接的就当是初始的 */
  view(s: S, sessionId: number): S;
  /** 这次连接的状态：换了连接就是初始的 */
  current(sessionId: number): S;
  /** 动作开始：切到这次连接（换了连接先回到初始的），再写进去 */
  start(sessionId: number, change: Partial<S>): void;
  /** 之后的结果：还是这次连接才写，旧连接上迟到的丢掉 */
  patch(sessionId: number, change: Partial<S> | ((s: S) => Partial<S>)): void;
}

export function sessionScoped<S extends Scoped>(initial: S): SessionScoped<S> {
  const use = create<S>()(() => initial);
  const current = (sessionId: number): S => {
    const s = use.getState();
    return s.sessionId === sessionId ? s : { ...initial, sessionId };
  };
  return {
    use,
    view: (s, sessionId) => (s.sessionId === sessionId ? s : initial),
    current,
    start: (sessionId, change) => use.setState({ ...current(sessionId), ...change }, true),
    patch: (sessionId, change) => use.setState((s) => (s.sessionId === sessionId ? (typeof change === 'function' ? change(s) : change) : s)),
  };
}
