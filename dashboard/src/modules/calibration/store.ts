// 引导标定的进度：这次连接里保存过什么、整机检查过没有、"把现在的位置设为零点"做到哪了。
// 切到别的页再回来还留着；属于一次连接，换了连接就从头开始（viewOf）。
//
// 动作显式接收这次连接上的流程（flow.ts 的 CalibrationFlow），不把连接存成全局变量。

import type { CalibrationFlow } from './flow';
import type { GuideProgress } from './logic';
import { CalKind, JointFlag, RefPose, SampleKind } from './protocol';
import type { BoardReason, Failure } from '../../protocol/errors';
import { ProgressState } from '../../protocol/progress';
import { claimBoard } from '../../services/board';
import { sessionScoped } from '../../services/sessionScoped';

const ALL_JOINTS = 0x7fff;

/** 一键设零点做到哪：读舵机位置 → 写偏移 → 板子采样 → 保存 */
export type ZeroPhase = 'idle' | 'centering' | 'writing' | 'sampling' | 'saving';

/** 回中没做成时要显示的提示：词条在舵机设置模块里（modules/servoSetup 的 SetupNote） */
export interface CenterNote {
  tone: 'ok' | 'warn' | 'error';
  key: string;
  vars?: Record<string, string | number>;
  /** 板子回的失败：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

export interface GuideState extends GuideProgress {
  /** 下面的进度是哪次连接上的 */
  sessionId: number | null;
  /** 用户点过"装好了"：机器人已经在站姿支架和颈部夹具上 */
  bracketed: boolean;
  zero: {
    phase: ZeroPhase;
    /** 读舵机位置读到第几遍 */
    progress: [number, number] | null;
    /** 回中没做成的提示 */
    note: CenterNote | null;
    /** 这一轮做成了（采样通过、已经保存） */
    done: boolean;
  };
}

const initial: GuideState = { sessionId: null, bracketed: false, saved: 0, ignorePoses: 0, checked: false, zero: { phase: 'idle', progress: null, note: null, done: false } };

const scoped = sessionScoped(initial);

export const useGuide = scoped.use;

/** 页面看到的进度：不是这次连接的就当没有 */
export const viewOf = scoped.view;

/** 这次连接的进度：换了连接从空的开始 */
const forSession = scoped.current;
/** 动作开始（用户点了按钮，同步的那一段）：切到这次连接再写 */
const begin = scoped.start;
/** 等完以后的结果：还是这次连接才写，旧连接上迟到的不会把新连接的进度冲掉 */
const patch = scoped.patch;

function patchZero(sessionId: number, change: Partial<GuideState['zero']>): void {
  patch(sessionId, (s) => ({ zero: { ...s.zero, ...change } }));
}

/** 动作要的东西：这次连接的编号和它的标定流程 */
export interface GuideTarget {
  sessionId: number;
  flow: CalibrationFlow;
}

/** 保存这些种类；板子确认了才记成"这次保存过" */
export async function saveKinds(target: GuideTarget, kinds: number): Promise<boolean> {
  await target.flow.save(kinds);
  const ok = target.flow.store.getState().message?.key === 'cal.save.done';
  if (ok) {
    patch(target.sessionId, (s) => ({ saved: s.saved | kinds }));
  }
  return ok;
}

/**
 * 把现在的位置设为零点：舵盘装在哪个角度都行，所以先把十五只舵机回中（改舵机自己的位置偏移，舵机不转），
 * 再让板子采样，采样通过就保存。center 由页面给（舵机设置模块的 centerWholeDuck）；
 * 给 null 是这次连接改不了舵机的偏移，只采样、保存。
 */
export async function setZeroHere(
  target: GuideTarget,
  center: ((onProgress: (done: number, total: number) => void) => Promise<CenterNote | null>) | null,
): Promise<void> {
  const { sessionId, flow } = target;
  if (forSession(sessionId).zero.phase !== 'idle') {
    return;
  }
  // 回中、采样、保存独占板子：别的页在更新固件、装模型……时不做
  const release = claimBoard('calibration');
  if (!release) {
    return;
  }
  begin(sessionId, {
    saved: forSession(sessionId).saved & ~CalKind.JOINTS,
    checked: false,
    zero: { phase: 'centering', progress: null, note: null, done: false },
  });
  try {
    if (center) {
      const note = await center((done, total) => patchZero(sessionId, { progress: [done, total], phase: done >= total ? 'writing' : 'centering' }));
      if (note) {
        patchZero(sessionId, { note });
        return;
      }
    }
    patchZero(sessionId, { phase: 'sampling', progress: null });
    await flow.startJoints(ALL_JOINTS, RefPose.MODEL_ZERO);
    await flow.sampling();
    const h = flow.store.getState().latest?.header;
    const sampled = h?.progress.which === SampleKind.JOINTS && h.progress.state === ProgressState.DONE && (h.preview_kinds & CalKind.JOINTS) !== 0;
    if (!sampled) {
      return;
    }
    patchZero(sessionId, { phase: 'saving' });
    if (await saveKinds(target, CalKind.JOINTS)) {
      patchZero(sessionId, { done: true });
    }
  } finally {
    patchZero(sessionId, { phase: 'idle', progress: null });
    release();
  }
}

/** 采样时动了的舵机编号（上一次关节采样的报告） */
export function movedIds(flow: Pick<CalibrationFlow, 'store'>): number[] {
  const { report, active } = flow.store.getState();
  return (report?.report?.joints ?? []).flatMap((j, k) => {
    const id = active?.block?.joints[k]?.id;
    return j.flags & JointFlag.MOVED && id !== undefined ? [id] : [];
  });
}

/**
 * 采 IMU 的一步，等它采完；放平、低头两步都采好、板子也算出了安装角，就自动保存，不用再点一次。
 * "重新标定 IMU"先不算数的那个姿势，从这里起又算数。没采成、没算出来就不保存，页面上说明为什么。
 */
export async function startImuStep(target: GuideTarget, step: 'level' | 'nose'): Promise<void> {
  const { flow, sessionId } = target;
  // 采样、保存独占板子
  const release = claimBoard('calibration');
  if (!release) {
    return;
  }
  try {
    const s = forSession(sessionId);
    begin(sessionId, { ignorePoses: s.ignorePoses & ~(step === 'level' ? 1 : 2), saved: s.saved & ~CalKind.IMU, checked: false });
    await flow.startImu(step);
    await flow.sampling();
    const { latest, report } = flow.store.getState();
    const h = latest?.header;
    const both = h !== undefined && h.progress.state === ProgressState.DONE && (h.imu_poses & 3) === 3 && forSession(sessionId).ignorePoses === 0;
    if (both && (h.preview_kinds & CalKind.IMU) !== 0 && report?.report?.compute_state === 1) {
      await saveKinds(target, CalKind.IMU);
    }
  } finally {
    release();
  }
}

/** 重新标定 IMU：这次的 IMU 结果不算数，两步采样和保存都重新来。板上保存的在新的保存之前照常用着 */
export async function redoImu(target: GuideTarget): Promise<void> {
  begin(target.sessionId, { ignorePoses: 3, saved: forSession(target.sessionId).saved & ~CalKind.IMU, checked: false });
  await target.flow.cancel().catch(() => undefined);
}

/** 重新设零点：这次的关节结果不算数 */
export function redoZero(sessionId: number): void {
  const s = forSession(sessionId);
  begin(sessionId, { saved: s.saved & ~CalKind.JOINTS, checked: false, zero: { ...s.zero, done: false, note: null } });
}

export function markBracketed(sessionId: number): void {
  begin(sessionId, { bracketed: true });
}

export function markChecked(sessionId: number): void {
  if (!forSession(sessionId).checked) {
    begin(sessionId, { checked: true });
  }
}
