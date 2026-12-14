// 控制页的状态和发 DRIVE 的循环。页面打开、标签页看得见时 startDriving，离开或切走时停：不再发，
// 固件 0.25 秒没收到就让机器鸭停步，1 秒松力（和遥控器丢了一样）。
//
// 循环期间暂停会话自己读 STATUS：DRIVE 的回复就是一份 STATUS，谁在用舵机、状态、停止原因、
// 倾斜、关节位置都在里面，每次都是新的。每份回复也交给全局（link.publishStatus），顶栏和别的页面看到的状态照样在动。
// 2026-11-26 在 Mac 上经蓝牙以 100 ms 的间隔量过：96 字节的回复和以前 4 字节的一样快（来回中位数都是 60 ms）。
// 结果属于一次连接：换了连接页面看到的是初始的样子（viewOf）。

import { Op, Why } from '../../protocol/commands';
import type { Failure } from '../../protocol/errors';
import { ClosedError, failedWith, failureOf, TimeoutError } from '../../protocol/errors';
import type { DuckConnection } from '../../services/connection';
import type { DriveIntent, Sticks } from './logic';
import { afterReply, CENTRED, IDLE_INTENT, inputOf, mergeSticks, pulse, stand, toggleHold } from './logic';
import type { DriveReply } from './protocol';
import { decodeDrive, encodeDrive } from './protocol';
import { sessionScoped } from '../../services/sessionScoped';

/** 循环要的那几样：发命令、松力、暂停轮询、把 STATUS 交给全局、这种连法的节奏 */
export type DriveLink = Pick<DuckConnection, 'request' | 'stop' | 'pausePolling' | 'publishStatus' | 'timing'>;

export interface DriveState {
  /** 下面的结果是哪次连接上得到的 */
  sessionId: number | null;
  running: boolean;
  intent: DriveIntent;
  /** 屏幕上的两个摇杆、键盘：分开记，发的时候合起来（mergeSticks） */
  pad: Sticks;
  keys: Sticks;
  /** 最近一次回复（一份 STATUS）；另一个连接在控制（NOT_NOW / DRIVEN_ELSEWHERE）时是 null */
  reply: DriveReply | null;
  busy: boolean;
  /** 连着几次没等到回复 */
  misses: number;
  /** 板子回的失败（页面按原因说），或者别的错误的文字 */
  error: Failure | null;
}

const initial: DriveState = { sessionId: null, running: false, intent: IDLE_INTENT, pad: CENTRED, keys: CENTRED, reply: null, busy: false, misses: 0, error: null };

const scoped = sessionScoped(initial);

export const useDrive = scoped.use;

export const viewOf = scoped.view;

export interface DriveOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let stopCurrent: (() => void) | null = null;

/** 开始一直发 DRIVE（先发站起关）；返回停下的函数。同一时间只有一个循环 */
export function startDriving(link: DriveLink, sessionId: number, options: DriveOptions = {}): () => void {
  stopCurrent?.();
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? realSleep;
  const token = { alive: true };
  // 每次开始都从初始的样子开始（上一次的回复、摇杆不留）
  useDrive.setState({ ...initial, sessionId, running: true }, true);
  const set = (change: (s: DriveState) => Partial<DriveState>) => {
    if (token.alive) {
      scoped.patch(sessionId, change);
    }
  };

  const run = async () => {
    const resume = await link.pausePolling();
    try {
      while (token.alive) {
        const t0 = now();
        const s = useDrive.getState();
        try {
          const data = await link.request(Op.DRIVE, encodeDrive(inputOf(s.intent, mergeSticks(s.pad, s.keys), t0)));
          const reply = decodeDrive(data);
          set((cur) => ({ reply, busy: false, misses: 0, error: null, intent: afterReply(cur.intent, reply, now()) }));
          if (token.alive) {
            link.publishStatus(reply);
          }
        } catch (error) {
          if (error instanceof ClosedError) {
            break;
          }
          if (failedWith(error, Why.DRIVEN_ELSEWHERE)) {
            set(() => ({ reply: null, busy: true, intent: IDLE_INTENT, error: null }));
          } else if (error instanceof TimeoutError) {
            set((cur) => ({ misses: cur.misses + 1 }));
          } else {
            set(() => ({ error: failureOf(error) }));
          }
        }
        const wait = link.timing.driveEveryMs - (now() - t0);
        if (token.alive && wait > 0) {
          await sleep(wait);
        }
      }
    } finally {
      resume();
    }
  };
  void run();

  const stop = () => {
    if (!token.alive) {
      return;
    }
    scoped.patch(sessionId, { running: false, intent: IDLE_INTENT, pad: CENTRED, keys: CENTRED });
    token.alive = false;
    if (stopCurrent === stop) {
      stopCurrent = null;
    }
  };
  stopCurrent = stop;
  return stop;
}

// ---------- 动作（页面上的按钮、摇杆） ----------

const patchIntent = (change: (intent: DriveIntent) => DriveIntent) => useDrive.setState((s) => ({ intent: change(s.intent) }));

export const standUp = (now = performance.now()): void => patchIntent(() => stand(now));

/** 松力：DISARM 排到队首马上发，之后发站起关 */
export function goLimp(link: Pick<DriveLink, 'stop'>): Promise<unknown> {
  patchIntent(() => IDLE_INTENT);
  return link.stop().catch(() => undefined);
}

export const toggleMouth = (): void => patchIntent((i) => ({ ...i, mouth: !i.mouth }));

/** 按住的动作（坐站这种）：开关 */
export const toggleHoldAction = (slot: number): void => patchIntent((i) => toggleHold(i, slot));

export const pressAction = (slot: number, now = performance.now()): void => patchIntent((i) => pulse(i, slot, now));

export const setPad = (change: Partial<Sticks>): void => useDrive.setState((s) => ({ pad: { ...s.pad, ...change } }));

export const setKeys = (keys: Sticks): void => useDrive.setState({ keys });
