// 舵机设置页的状态和动作。页面只显示这里的状态、按钮调这里的动作；扫描到什么、正在做什么、提示什么都在这里改，
// 页面自己只留输入框这类纯界面的东西。
// 总线上的流程在 flow.ts，这里只管"调哪一步、结果放哪"。
//
// 结果属于一次连接：状态里记着是哪次连接（sessionId）读到的，换了连接页面看到的是空的（viewOf），
// 旧连接上没做完的流程迟到的结果也不会写进来。离开页面时扫描结果和提示清掉（leavePage）：回来时舵机可能换过了；
// 正在做的事（"一次只做一件"）留着。

import { Reply, Why, whyName } from '../../protocol/commands';
import type { BoardReason, Failure } from '../../protocol/errors';
import { failedWith, failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import type { ServoSetup } from './flow';
import { SetupError } from './flow';
import type { ServoDetails } from './protocol';
import type { ServoSetupKey } from './strings';
import { claimBoard } from '../../services/board';
import { sessionScoped } from '../../services/sessionScoped';

export type SetupJob = 'scan' | 'center' | 'id';

export interface SetupNote {
  tone: 'ok' | 'warn' | 'error';
  key: ServoSetupKey;
  vars?: Record<string, string | number>;
  /** 板子回的失败：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

export interface ServoSetupState {
  /** 下面的结果是哪次连接上得到的 */
  sessionId: number | null;
  /** 正在做的事；进度只有扫描时有 */
  running: { job: SetupJob; progress: [number, number] | null } | null;
  /** 扫描到的编号；null 是还没扫描 */
  found: number[] | null;
  /** 只接了一颗时它的详情 */
  details: ServoDetails | null;
  note: SetupNote | null;
}

const initial: ServoSetupState = { sessionId: null, running: null, found: null, details: null, note: null };

const scoped = sessionScoped(initial);

export const useServoSetup = scoped.use;

/** 动作要的东西：这次连接上的流程，和这次连接的编号 */
export interface SetupTarget {
  setup: ServoSetup;
  sessionId: number;
}

/** 页面看到的状态：不是这次连接的结果就当没有 */
export const viewOf = scoped.view;

/** 由状态算出来的，不另外存 */
export function derive(s: ServoSetupState) {
  return {
    /** 只接了一颗、型号认识：能回中、改编号 */
    single: s.details?.supported && s.found?.length === 1 ? s.details : null,
  };
}

/** 板子或流程报的错 → 页面上的提示 */
export function noteFor(error: unknown): SetupNote {
  if (error instanceof SetupError) {
    return { tone: error.problem === 'sameId' ? 'warn' : 'error', key: `problem.${error.problem}`, vars: error.vars };
  }
  // 板子回的失败。几种在这一页有更具体的说法；别的按原因说
  if (failedWith(error, Why.NOT_ARMED)) {
    return { tone: 'error', key: 'reply.notArmed' };
  }
  if (failedWith(error, Why.SERVO_BUS)) {
    return { tone: 'error', key: 'reply.busError' };
  }
  if (failedWith(error, Why.SERVO_SILENT, Why.SERVO_REPLY)) {
    return { tone: 'error', key: 'reply.bus', vars: { name: whyName(error.why) } };
  }
  if (error instanceof ReplyError) {
    return { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'reply.refused', reason: reasonOf(error) };
  }
  return { tone: 'error', key: 'error', failure: failureOf(error) };
}

// ---------- 内部 ----------

const forSession = scoped.current;
const patch = scoped.patch;

let scanAbort: AbortController | null = null;

const isAbort = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

/** 做一件事：同时只做一件，并且独占板子（别的页在更新固件、装模型……时不做）；出错变成提示（取消扫描不算错）；做完清掉"正在做" */
async function run(
  t: SetupTarget,
  job: SetupJob,
  work: (set: (change: Partial<ServoSetupState>) => void, s: ServoSetupState) => Promise<void>,
): Promise<void> {
  const s = forSession(t.sessionId);
  if (s.running) {
    return;
  }
  const release = claimBoard('servoSetup');
  if (!release) {
    return;
  }
  scoped.start(t.sessionId, { running: { job, progress: null }, note: null });
  const set = (change: Partial<ServoSetupState>) => patch(t.sessionId, change);
  try {
    await work(set, s);
  } catch (error) {
    if (!isAbort(error)) {
      set({ note: noteFor(error) });
    }
  } finally {
    set({ running: null });
    release();
  }
}

// ---------- 动作（页面上的按钮） ----------

/** 扫描舵机口；只有一颗时接着读它的详情 */
export const scanServos = (t: SetupTarget): Promise<void> =>
  run(t, 'scan', async (set) => {
    set({ found: null, details: null });
    scanAbort = new AbortController();
    const ids = await t.setup.scan((done, total) => set({ running: { job: 'scan', progress: [done, total] } }), scanAbort.signal);
    set({ found: ids });
    if (ids.length === 1) {
      set({ details: await t.setup.inspect(ids[0]!) });
    }
  });

/** 停下正在进行的扫描（扫一遍要几秒，没人看了就不占总线） */
export function cancelScan(): void {
  scanAbort?.abort();
  scanAbort = null;
}

/**
 * 离开页面：停下扫描；扫描结果、详情、提示是这一次看的，不留（回来时舵机可能换过了，要重新扫描）。
 * 正在做别的事（回中、改编号）时不动，做完照样写进来
 */
export function leavePage(): void {
  cancelScan();
  useServoSetup.setState((s) => (s.running ? s : { found: null, details: null, note: null }));
}

/** 单颗回中。失败时重读一次详情，表里显示的是舵机现在的样子 */
export const centerServo = (t: SetupTarget): Promise<void> =>
  run(t, 'center', async (set, s) => {
    const id = derive(s).single?.id;
    if (id === undefined) {
      return;
    }
    try {
      const after = await t.setup.center(id);
      set({ details: after, note: { tone: 'ok', key: 'center.done', vars: { offset: after.offset, position: after.position ?? '?' } } });
    } catch (error) {
      set({ details: await t.setup.inspect(id).catch(() => null) });
      throw error;
    }
  });

/** 改编号。失败时不知道舵机现在是哪个编号，清掉扫描结果，让用户重新扫描 */
export const changeServoId = (t: SetupTarget, to: number): Promise<void> =>
  run(t, 'id', async (set, s) => {
    const old = derive(s).single?.id;
    if (old === undefined) {
      return;
    }
    try {
      const after = await t.setup.changeId(old, to);
      set({ details: after, found: [after.id], note: { tone: 'ok', key: 'id.done', vars: { old, id: after.id } } });
    } catch (error) {
      set({ found: null, details: null });
      throw error;
    }
  });

/** 演示里换了总线上挂的舵机：以前的结果都不算了 */
export function clearResults(sessionId: number): void {
  if (!forSession(sessionId).running) {
    scoped.start(sessionId, { found: null, details: null, note: null });
  }
}
