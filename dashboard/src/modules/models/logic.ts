// 模型页上的判断：每个位置那一行显示什么、"安装 / 更新"装什么装到哪、新的动作装到哪个位置。纯函数，Node 里能测。

import type { Cues } from '../../protocol/motionCues';
import type { DuckStatus } from '../../protocol/status';
import type { ActionKey, LibraryEntry } from './library';
import { entriesOf, LIBRARY_ACTIONS, LIBRARY_CHANNELS, LIBRARY_CUES, libraryEntryFor, libraryNetworkFor, libraryStaleFor } from './library';
import type { ModelInfo, ModelParams } from './protocol';
import { ACTION_SLOTS, Command, isWalkModel, ParamFlag, SlotState, STEP_MS, Trigger, WALK_SLOT } from './protocol';
import type { ModelOutcome } from './store';

export interface SlotRow {
  /** 模型的状态（0 没有，1 就绪……）；还没读到 STATUS 是 undefined */
  state: number | undefined;
  /** 自检误差（rad）：位置里有模型、做过自检才显示 */
  selftestError: number | null;
}

/**
 * 一个位置那一行。状态只在 STATUS 里（一直在更新），自检误差在这个位置的 MODELS 回复里。
 */
export function slotRow(slot: number, status: DuckStatus | null, info: ModelInfo | undefined): SlotRow {
  const state = status?.model_status[slot];
  const error = info && info.slot === slot ? info.selftest_error : null;
  return {
    state,
    selftestError: error !== null && error >= 0 && info?.slot_state === SlotState.HAS_MODEL ? error : null,
  };
}

/**
 * 表里列出来的动作位置，按位置号：装着模型的，还有文件头坏了、读不了的（固件换了文件格式以后，以前装的就是坏的；
 * 列出来才删得掉）。空着的、正忙的（片外 Flash 正在擦写，过一会儿再读就好）不列。
 */
export const listedActionSlots = (infos: Partial<Record<number, ModelInfo>>): number[] =>
  ACTION_SLOTS.filter((slot) => {
    const state = infos[slot]?.slot_state;
    return state === SlotState.HAS_MODEL || state === SlotState.BAD_HEADER || state === SlotState.UNREADABLE;
  });

/** 这个位置能直接装新的：空着，或者文件头坏了（固件不认它，留着也没用） */
export const isFreeSlot = (info: ModelInfo | undefined): boolean =>
  info?.slot_state === SlotState.EMPTY || info?.slot_state === SlotState.BAD_HEADER;

/** 新的动作装到哪：第一个空着（或者文件坏了）的动作位置；都占着（或者还没读到）是 null */
export function firstFreeSlot(infos: Partial<Record<number, ModelInfo>>, taken: readonly number[] = []): number | null {
  return ACTION_SLOTS.find((slot) => isFreeSlot(infos[slot]) && !taken.includes(slot)) ?? null;
}

/** 这个位置里是模型库的哪个动作：网络是模型库里的就算，改过参数的也算（不在模型库里的是 null） */
export const libraryActionOf = (info: ModelInfo | undefined): ActionKey | null => libraryNetworkFor(info)?.action ?? null;

/** 这个位置上的模型推荐的开关（模型库里的动作才有）；0 是没有 */
export const recommendedChannel = (info: ModelInfo | undefined): number => {
  const action = libraryActionOf(info);
  return action ? LIBRARY_CHANNELS[action] : 0;
};

/** 这个位置上的模型推荐的配音（模型库里的动作才有）；null 是没有 */
export const recommendedCues = (info: ModelInfo | undefined): Cues | null => {
  const action = libraryActionOf(info);
  return action && action !== 'walk' ? LIBRARY_CUES[action] : null;
};

/** 装一个模型库里的模型：装哪个、装到哪个位置 */
export interface LibraryInstall {
  entry: LibraryEntry;
  slot: number;
}

/**
 * "安装 / 更新"装的、菜单上"模型"旁边标的数：模型库里每个动作的最新一个。走路装到位置 0；
 * 动作在板上已经有（同一个动作的旧版本）就换掉那个位置，没有就装进下一个空位置（文件坏了的也算空的）。
 * 装着同一个动作最新版本的、不在模型库里的（自己训练的、从文件装的）、模型库的网络改过参数的都不动；还没读到的位置不算。
 */
export function libraryUpdates(infos: Partial<Record<number, ModelInfo>>): LibraryInstall[] {
  const out: LibraryInstall[] = [];
  const taken: number[] = [];
  for (const action of LIBRARY_ACTIONS) {
    const first = entriesOf(action)[0];
    if (!first) {
      continue;
    }
    if (action === 'walk') {
      const info = infos[WALK_SLOT];
      const installed = libraryEntryFor(info);
      if (info && (isFreeSlot(info) || (installed && installed !== first) || libraryStaleFor(info))) {
        out.push({ entry: first, slot: WALK_SLOT });
      }
      continue;
    }
    const at = ACTION_SLOTS.filter((slot) => libraryActionOf(infos[slot]) === action);
    if (at.some((slot) => libraryEntryFor(infos[slot]) === first)) {
      continue;
    }
    // 板上有这个动作：换掉模型库里的旧版本（或者以前导出的同一个）；只有改过参数的就不动它，也不再装一个
    const older = at.find((slot) => libraryEntryFor(infos[slot]) !== null || libraryStaleFor(infos[slot]) !== null);
    if (older === undefined && at.length > 0) {
      continue;
    }
    const slot = older ?? firstFreeSlot(infos, taken);
    if (slot === undefined || slot === null) {
      continue;
    }
    taken.push(slot);
    out.push({ entry: first, slot });
  }
  return out;
}

/** "添加动作"里能挑的：模型库里的动作模型，板上还没有这个动作的，每个动作最新的排前面 */
export function addable(infos: Partial<Record<number, ModelInfo>>): LibraryEntry[] {
  const present = new Set(ACTION_SLOTS.map((slot) => libraryActionOf(infos[slot])));
  return LIBRARY_ACTIONS.filter((action) => action !== 'walk' && !present.has(action)).flatMap((action) => entriesOf(action));
}

/** 一个模型怎么跑，给人看的几样：手动还是摔倒以后、多长、按住、站好就结束 */
export type ParamsSummary =
  | { kind: 'walk' }
  | { kind: 'fall' }
  | { kind: 'hold' }
  | { kind: 'timed'; seconds: number; stood: boolean }
  | { kind: 'untilStood' };

export function paramsSummary(p: ModelParams): ParamsSummary {
  if (isWalkModel(p)) {
    return { kind: 'walk' };
  }
  if (p.trigger === Trigger.FALL) {
    return { kind: 'fall' };
  }
  if (p.command === Command.HOLD) {
    return { kind: 'hold' };
  }
  const stood = (p.flags & ParamFlag.ENDS_STOOD) !== 0;
  return p.steps > 0 ? { kind: 'timed', seconds: (p.steps * STEP_MS) / 1000, stood } : { kind: 'untilStood' };
}

/** "现在的模型"那一格：模型库里的、模型库的网络改过参数的、有名字的、没名字的，或者位置的状态（空、正在擦……） */
export type ModelLabel =
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'library'; entry: LibraryEntry }
  | { kind: 'stale'; entry: LibraryEntry }
  | { kind: 'modified'; entry: LibraryEntry }
  | { kind: 'named'; name: string }
  | { kind: 'unnamed' }
  | { kind: 'slot'; slotState: number };

export function modelLabel(info: ModelInfo | undefined, reading: boolean): ModelLabel {
  if (!info) {
    return reading ? { kind: 'loading' } : { kind: 'unknown' };
  }
  const entry = libraryEntryFor(info);
  if (entry) {
    return { kind: 'library', entry };
  }
  const stale = libraryStaleFor(info);
  if (stale) {
    return { kind: 'stale', entry: stale };
  }
  const network = libraryNetworkFor(info);
  if (network) {
    return { kind: 'modified', entry: network };
  }
  if (info.slot_state !== SlotState.HAS_MODEL) {
    return { kind: 'slot', slotState: info.slot_state };
  }
  return info.name ? { kind: 'named', name: info.name } : { kind: 'unnamed' };
}

/** 一行的下拉框选着哪个 */
export interface LibraryPick {
  /** 下拉框选着的；null 是板上装着的那个不在模型库里的模型（自己训练的、从文件装的） */
  chosen: LibraryEntry | null;
  /** 选着的就是板上装着的，不用装 */
  installed: boolean;
  /** 选着的是板上装着的，模型库里有比它新的 */
  newer: boolean;
}

/**
 * 一行的下拉框（这个动作在模型库里的模型，最新的在最前）选着哪个。下拉框也是"现在用的模型"那一格：
 * 没挑过时选着板上装着的；板上的不在模型库里就选着它自己；位置空着、坏了、还没读到，选着最新的。
 */
export function libraryPick(entries: readonly LibraryEntry[], label: ModelLabel, picked: string | null): LibraryPick | null {
  const first = entries[0];
  if (!first) {
    return null;
  }
  const installed = label.kind === 'library' ? label.entry : null;
  const offLibrary = label.kind === 'named' || label.kind === 'unnamed' || label.kind === 'modified';
  // 以前导出的同一个：选着它，按"安装"换成现在模型库里的文件
  const stale = label.kind === 'stale' ? label.entry : null;
  const chosen = entries.find((entry) => entry.id === picked) ?? installed ?? stale ?? (offLibrary ? null : first);
  const isInstalled = chosen === null || chosen === installed;
  return { chosen, installed: isInstalled, newer: isInstalled && installed !== null && installed !== first };
}

/** 上一次安装的结果只在同一次连接上显示；"连接断开了"要等重新连上以后才看得到，所以不管是哪次连接都显示 */
export function outcomeToShow<T extends ModelOutcome & { sessionId: number }>(last: T | null, sessionId: number): T | null {
  return last && (last.sessionId === sessionId || (!last.ok && last.code === 'closed')) ? last : null;
}

/**
 * 一个位置叫什么（控制、开关、概览几页也用）：模型库里的就是它的动作（action.<动作> 的词条），
 * 不在模型库里的是文件头里的名字（去掉开头那个词，和模型库的名字一样排法），没名字的按位置号叫。
 */
export type SlotName = { kind: 'action'; action: ActionKey } | { kind: 'name'; name: string } | { kind: 'slot'; slot: number };

export function slotName(info: ModelInfo | undefined, slot: number): SlotName {
  const action = libraryActionOf(info);
  if (action) {
    return { kind: 'action', action };
  }
  const name = info?.slot_state === SlotState.HAS_MODEL ? info.name.trim() : '';
  const space = name.indexOf(' ');
  return name ? { kind: 'name', name: space > 0 ? name.slice(space + 1) : name } : { kind: 'slot', slot };
}

// ---------- 自己训练的网络：一个动作怎么跑，回答五个问题 ----------

/** ① 什么时候做：拨开关就做（摇杆要先松开）；摔倒了自己做 */
export type StartWhen = 'hand' | 'fall';
/** ② 做的时候提醒它做到哪儿：不用；像钟表走一圈；开关开着一直做 */
export type Cue = 'none' | 'clock' | 'hold';
/** ③ 什么时候算做完：到点；站稳了 */
export type EndWhen = 'time' | 'stood';
/** ⑤ 歪得太厉害怎么办：不管；超过几度泄力；超过几度泄力，装了起身就让它爬起来 */
export type TiltRule = 'none' | 'limp' | 'limpOrGetUp';

/**
 * 一个模型怎么跑，按五个问题说（时间都是秒）。和模型文件头里的参数（duck-onboard walker_params_t）一一对得上：
 * answersOf、paramsOf 来回换一次不变。走路模型（walk）只用 ⑤ 和平滑，别的不看。
 * 切换选项时另一边的数还留着（比如"到点"的秒数和"站稳了"的最多几秒是两个数），换回来不用重填。
 */
export interface Answers {
  walk: boolean;
  start: StartWhen;
  cue: Cue;
  /** ② 像钟表走一圈：一圈几秒 */
  clockSeconds: number;
  end: EndWhen;
  /** ③ 到点：做几秒 */
  seconds: number;
  /** ③ 站稳了：至少做几秒 */
  minSeconds: number;
  /** ③ 站稳了：最多做几秒；null 是不限 */
  maxSeconds: number | null;
  /** ③ 站稳了：两个膝盖也要回到站姿 */
  knees: boolean;
  /** ④ 开头张嘴几秒，0 不张 */
  mouthSeconds: number;
  tilt: TiltRule;
  /** ⑤ 超过几度 */
  tiltDeg: number;
  legAlpha: number;
  headAlpha: number;
}

const toSeconds = (steps: number): number => (steps * STEP_MS) / 1000;
const toSteps = (seconds: number): number => Math.max(0, Math.round((seconds * 1000) / STEP_MS));

/** 文件头里的参数说成五个问题的答案 */
export function answersOf(p: ModelParams): Answers {
  const stood = (p.flags & ParamFlag.ENDS_STOOD) !== 0;
  const seconds = p.steps > 0 ? toSeconds(p.steps) : 3;
  return {
    walk: isWalkModel(p),
    start: p.trigger === Trigger.FALL ? 'fall' : 'hand',
    cue: p.command === Command.PHASE ? 'clock' : p.command === Command.HOLD ? 'hold' : 'none',
    clockSeconds: p.phase_steps > 0 ? toSeconds(p.phase_steps) : seconds,
    end: stood ? 'stood' : 'time',
    seconds,
    minSeconds: toSeconds(p.min_steps),
    maxSeconds: stood && p.steps > 0 ? toSeconds(p.steps) : null,
    knees: (p.flags & ParamFlag.STOOD_KNEES) !== 0,
    mouthSeconds: toSeconds(p.mouth_steps),
    tilt: p.flags & ParamFlag.FALL_RULE ? 'limpOrGetUp' : p.tilt_deg > 0 ? 'limp' : 'none',
    tiltDeg: p.tilt_deg > 0 ? p.tilt_deg : 25,
    legAlpha: p.leg_alpha,
    headAlpha: p.head_alpha,
  };
}

/** "开关开着一直做"只能站稳了才算完（开关关了以后）：③ 实际用的是哪个 */
export const endOf = (a: Answers): EndWhen => (a.cue === 'hold' ? 'stood' : a.end);

/** 五个问题的答案写成文件头里的参数（固件 params_ok 的规矩由 answersProblem 先查） */
export function paramsOf(a: Answers): ModelParams {
  const tilt_deg = a.tilt === 'none' ? 0 : Math.round(a.tiltDeg);
  const fallRule = a.tilt === 'limpOrGetUp' ? ParamFlag.FALL_RULE : 0;
  if (a.walk) {
    return { command: Command.STICKS, trigger: Trigger.HAND, flags: fallRule, tilt_deg, steps: 0, min_steps: 0, phase_steps: 0, mouth_steps: 0, leg_alpha: a.legAlpha, head_alpha: a.headAlpha };
  }
  const stood = endOf(a) === 'stood';
  const flags = (stood ? ParamFlag.ENDS_STOOD : 0) | (stood && a.knees ? ParamFlag.STOOD_KNEES : 0) | fallRule;
  return {
    command: a.cue === 'clock' ? Command.PHASE : a.cue === 'hold' ? Command.HOLD : Command.ZERO,
    trigger: a.start === 'fall' ? Trigger.FALL : Trigger.HAND,
    flags,
    tilt_deg,
    steps: stood ? (a.maxSeconds === null ? 0 : toSteps(a.maxSeconds)) : toSteps(a.seconds),
    min_steps: stood ? toSteps(a.minSeconds) : 0,
    phase_steps: a.cue === 'clock' ? toSteps(a.clockSeconds) : 0,
    mouth_steps: toSteps(a.mouthSeconds),
    leg_alpha: a.legAlpha,
    head_alpha: a.headAlpha,
  };
}

/** 板子会拒收的答案（固件 params_ok 的规矩，说给人听）；没问题是 null。页面上不能搭配的选项直接不给选，这里查填的数 */
export type AnswersProblem = 'clockTooFast' | 'noTime' | 'minOverMax' | 'holdByFall' | 'tilt' | 'tooLong' | 'smoothing' | null;

const STEPS_MAX = 0xffff;

export function answersProblem(a: Answers): AnswersProblem {
  const p = paramsOf(a);
  if (!(a.legAlpha >= 0 && a.legAlpha < 1 && a.headAlpha >= 0 && a.headAlpha < 1)) {
    return 'smoothing';
  }
  if (a.tilt !== 'none' && !(p.tilt_deg >= 1 && p.tilt_deg <= 89)) {
    return 'tilt';
  }
  if (a.walk) {
    return null;
  }
  if (a.start === 'fall' && a.cue === 'hold') {
    return 'holdByFall';
  }
  if ([p.steps, p.min_steps, p.phase_steps, p.mouth_steps].some((n) => n > STEPS_MAX)) {
    return 'tooLong';
  }
  if (a.cue === 'clock' && p.phase_steps < 50) {
    return 'clockTooFast';
  }
  if (endOf(a) === 'time' && p.steps === 0) {
    return 'noTime';
  }
  if (p.steps > 0 && p.min_steps > p.steps) {
    return 'minOverMax';
  }
  return null;
}
