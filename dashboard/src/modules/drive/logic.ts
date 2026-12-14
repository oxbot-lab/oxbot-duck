// 控制页的判断：用户想要什么（intent）怎么变成每次发的 DRIVE、回复来了以后怎么变、按钮能不能按、键盘怎么当摇杆。纯函数。
//
// 固件的规矩：开机、每次停下、DRIVE 停发超过 1 秒以后，网页的"站起"要先关一次才算数；谁先让它站起，这一次就听谁的。
// 所以网页平时发站起关；点"站起"才开；这一次结束了（回复不再说是这个连接在控制）就回到关。

import { DuckState, LIMP_STATES } from '../../protocol/status';
import type { DriveInput, DriveReply } from './protocol';
import { sticksCentred } from './protocol';
import { BusUser } from '../../protocol/status';

/** 一般的动作：按一下，开关开这么久再关（固件要见到开关先关后开，一圈 20 ms，DRIVE 100 ms 一次） */
export const PULSE_MS = 400;
/** 点了"站起"，这么久还没轮到这个连接控制，就当没站起来（摇杆没回中、自检没过……原因在回复的停止原因里） */
export const STAND_WAIT_MS = 1500;
/** 走了这么久动作开关才算数（duck-onboard WALKER_SWITCH_MIN_BASE_MS） */
export const MOVE_AFTER_WALK_MS = 1000;

export interface Sticks {
  /** −1..1：往前、往左、逆时针 */
  forward: number;
  left: number;
  turn: number;
}

export const CENTRED: Sticks = { forward: 0, left: 0, turn: 0 };

export interface DriveIntent {
  on: boolean;
  mouth: boolean;
  /** 开着的"按住"的动作（坐站这种，开关开着一直做）的位置；null 是没有 */
  hold: number | null;
  /** 按了一下的动作：这个位置的开关开到 until（performance.now()）为止 */
  pulse: { slot: number; until: number } | null;
  /** 点"站起"的时刻；轮到这个连接控制以后是 null */
  standAt: number | null;
  /** 这一次是这个连接在控制（回复说过"这个连接"） */
  driving: boolean;
}

export const IDLE_INTENT: DriveIntent = { on: false, mouth: false, hold: null, pulse: null, standAt: null, driving: false };

/** 这一刻要发的 DRIVE */
export function inputOf(intent: DriveIntent, sticks: Sticks, now: number): DriveInput {
  const pulsing = intent.pulse !== null && now < intent.pulse.until ? intent.pulse.slot : 0;
  return {
    on: intent.on,
    mouth: intent.on && intent.mouth,
    action: intent.on ? (intent.hold ?? pulsing) : 0,
    ...(intent.on ? sticks : CENTRED),
  };
}

/** 回复来了以后：轮到这个连接了、这一次结束了、点了站起却没站起来 */
export function afterReply(intent: DriveIntent, reply: DriveReply, now: number): DriveIntent {
  const pulse = intent.pulse && now < intent.pulse.until ? intent.pulse : null;
  if (reply.bus_user === BusUser.THIS_DRIVES) {
    if (reply.state === DuckState.STALL_RETRY) {
      return { ...intent, mouth: false, pulse: null, hold: null, standAt: null, driving: intent.on };
    }
    return { ...intent, pulse, standAt: null, driving: intent.on };
  }
  if (intent.driving) {
    return IDLE_INTENT; // 停下了（松力、倾斜、遥控器拨关……）：下次要重新点站起
  }
  if (intent.on && intent.standAt !== null && now - intent.standAt > STAND_WAIT_MS) {
    return IDLE_INTENT;
  }
  return { ...intent, pulse };
}

export const stand = (now: number): DriveIntent => ({ ...IDLE_INTENT, on: true, standAt: now });

export const pulse = (intent: DriveIntent, slot: number, now: number): DriveIntent => ({ ...intent, pulse: { slot, until: now + PULSE_MS } });
/** "按住"的动作：开着就关，关着就开 */
export const toggleHold = (intent: DriveIntent, slot: number): DriveIntent => ({ ...intent, hold: intent.hold === slot ? null : slot });

const WALK_STATES: ReadonlySet<number> = new Set([DuckState.WALKING]);
/** 这几种状态下机器鸭在做动作（结束了自己接着走） */
const MOVE_STATES: ReadonlySet<number> = new Set([DuckState.ACTING, DuckState.FALLEN]);

export type DriveButton = 'stand' | 'limp' | 'mouth';

/** 控制页上的一个动作按钮：板上一个手动的动作（模型文件头里的参数） */
export interface ActionButton {
  slot: number;
  /** 按住的动作（开关开着一直做）：按钮是开关 */
  hold: boolean;
  /** 模型就绪 */
  ready: boolean;
}

/** 按钮能不能按。reply 是 null（还没回复、另一个连接在控制）时只有松力能按 */
export function enabled(button: DriveButton, reply: DriveReply | null, intent: DriveIntent, sticks: Sticks): boolean {
  const mine = reply?.bus_user === BusUser.THIS_DRIVES;
  const state = reply?.state ?? -1;
  switch (button) {
    case 'stand':
      return reply !== null && reply.bus_user === BusUser.FREE && LIMP_STATES.has(state) && !intent.on && sticksCentred(sticks);
    case 'limp':
      return true; // 松力（DISARM）什么时候都能发
    case 'mouth':
      return mine && (WALK_STATES.has(state) || state === DuckState.STANDING_UP);
  }
}

/** 一个动作按钮能不能按：走路中、摇杆回中（手动做的动作都要）、没有别的动作在按着；按住的那个在做着的时候能按（松开） */
export function actionEnabled(button: ActionButton, reply: DriveReply | null, intent: DriveIntent, sticks: Sticks): boolean {
  if (reply?.bus_user !== BusUser.THIS_DRIVES || !button.ready) {
    return false;
  }
  if (button.hold && intent.hold === button.slot) {
    return true;
  }
  return reply.state === DuckState.WALKING && intent.pulse === null && intent.hold === null && sticksCentred(sticks);
}

/** 在做动作（摇杆不管用） */
export const moving = (reply: DriveReply | null): boolean => reply !== null && MOVE_STATES.has(reply.state);

/**
 * 是这个连接让它上着力（站起、走、做动作、摔倒以后摆站姿）：离开这一页就不再发 DRIVE，机器鸭 1 秒后松力，换页前要问一声。
 * 起身卡住在等重试（STALL_RETRY）时已经松着
 */
export const leavingLimps = (reply: DriveReply | null): boolean =>
  reply?.bus_user === BusUser.THIS_DRIVES && !LIMP_STATES.has(reply.state) && reply.state !== DuckState.STALL_RETRY;

/** 谁在用舵机，词条的键 */
export function driverKey(
  reply: DriveReply | null,
  busy: boolean,
): 'drive.byOther' | 'drive.byRemote' | 'drive.byThis' | 'drive.byNone' | 'drive.byLease' | 'drive.waiting' {
  if (busy || reply?.bus_user === BusUser.OTHER_DRIVES) {
    return 'drive.byOther';
  }
  if (!reply) {
    return 'drive.waiting';
  }
  switch (reply.bus_user) {
    case BusUser.REMOTE:
      return 'drive.byRemote';
    case BusUser.THIS_DRIVES:
      return 'drive.byThis';
    case BusUser.THIS_LEASE:
    case BusUser.OTHER_LEASE:
      return 'drive.byLease';
    default:
      return 'drive.byNone';
  }
}

/** 键盘当摇杆：W S 前后，A D 左右横移，Q E（或 ← →）转向。按着的键（KeyboardEvent.code） */
export function sticksFromKeys(down: ReadonlySet<string>): Sticks {
  const axis = (plus: string[], minus: string[]) => (plus.some((k) => down.has(k)) ? 1 : 0) - (minus.some((k) => down.has(k)) ? 1 : 0);
  return {
    forward: axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']),
    left: axis(['KeyA'], ['KeyD']),
    turn: axis(['KeyQ', 'ArrowLeft'], ['KeyE', 'ArrowRight']),
  };
}

/** 摇杆盘上的一点（−1..1，往右、往上为正）夹到圆里 */
export function clampPad(x: number, y: number): [number, number] {
  const r = Math.hypot(x, y);
  return r > 1 ? [x / r, y / r] : [x, y];
}

/** 两个来源合在一起：屏幕上的摇杆和键盘，哪个推得多用哪个 */
export function mergeSticks(a: Sticks, b: Sticks): Sticks {
  const pick = (x: number, y: number) => (Math.abs(x) >= Math.abs(y) ? x : y);
  return { forward: pick(a.forward, b.forward), left: pick(a.left, b.left), turn: pick(a.turn, b.turn) };
}

// ---------- 站起前检查：照固件站起时的规矩（duck-onboard src/walker.c begin_stand_up、upright），从 STATUS 和正在用的关节标定看出来 ----------

/** 机身倾斜超过这么多度，走路的第一拍就松力（WALKER_MAX_TILT_DEG）；站起的 3 秒斜坡里不查 */
export const TILT_LIMIT_DEG = 25;
/** 普通关节离限位超过这么多格（约 5°）就拒绝站起（WALKER_OUT_OF_WINDOW，停止原因 6） */
export const FAR_COUNTS = 60;
/** 能转一圈以上的关节（joint_turns_freely）：髋俯仰 12、22，头偏航 32。出了限位要看舵机断没断过电（寄存器 54 的标记） */
export const TURNS_FREELY: ReadonlySet<number> = new Set([12, 22, 32]);
/** 其中不拦站起的（joint_never_stops）：带不回来、断过电，就这一次定在原地，别的照常站起来走 */
export const NEVER_STOPS: ReadonlySet<number> = new Set([32]);

export type CheckLevel = 'ok' | 'warn' | 'block';

export interface StandCheck {
  level: CheckLevel;
  key: 'check.notReady' | 'check.noTilt' | 'check.tilt' | 'check.tiltGetup' | 'check.tiltOk' | 'check.noCalibration' | 'check.noJoints' | 'check.far' | 'check.near' | 'check.hipOut' | 'check.yawOut' | 'check.jointsOk';
  /** 倾斜的度数 */
  deg?: number;
  /** 涉及的关节，总线顺序的 ID */
  ids?: number[];
}

export interface StandFacts {
  ready: boolean;
  tilt_deg: number | null;
  /** 15 个关节的原始计数，总线顺序（JOINTS）；0 是没读到 */
  position: readonly number[];
  /** 总线顺序的舵机 ID */
  ids: readonly number[];
  /** 正在用的窗口，按 ID；还没读到标定是 null */
  windows: Record<number, { goal_min_raw: number; goal_max_raw: number }> | null;
  /** 板上有能用的"摔倒以后"的动作：躺着站起，走路时按摔倒处理，不松力 */
  getupReady: boolean;
}

/** 离窗口多少格，窗口里是 0 */
const outside = (raw: number, w: { goal_min_raw: number; goal_max_raw: number }): number =>
  raw < w.goal_min_raw ? w.goal_min_raw - raw : raw > w.goal_max_raw ? raw - w.goal_max_raw : 0;

/** 点"站起"以后会怎样：一条一条，block 是一定站不起来（或者站完马上松力），warn 是能站但有事要知道 */
export function standChecks(f: StandFacts): StandCheck[] {
  const out: StandCheck[] = [];
  if (!f.ready) {
    out.push({ level: 'block', key: 'check.notReady' });
  }
  if (f.tilt_deg === null) {
    out.push({ level: 'warn', key: 'check.noTilt' });
  } else if (f.tilt_deg > TILT_LIMIT_DEG) {
    out.push({ level: f.getupReady ? 'warn' : 'block', key: f.getupReady ? 'check.tiltGetup' : 'check.tilt', deg: f.tilt_deg });
  } else {
    out.push({ level: 'ok', key: 'check.tiltOk', deg: f.tilt_deg });
  }
  if (!f.windows) {
    out.push({ level: 'warn', key: 'check.noCalibration' });
    return out;
  }
  const read = f.ids.map((id, k) => ({ id, raw: f.position[k] ?? 0, w: f.windows![id] })).filter((j) => j.raw !== 0 && j.w);
  if (read.length === 0) {
    out.push({ level: 'warn', key: 'check.noJoints' });
    return out;
  }
  const off = read.map((j) => ({ id: j.id, by: outside(j.raw, j.w!) })).filter((j) => j.by > 0);
  const plain = off.filter((j) => !TURNS_FREELY.has(j.id));
  const far = plain.filter((j) => j.by > FAR_COUNTS).map((j) => j.id);
  const near = plain.filter((j) => j.by <= FAR_COUNTS).map((j) => j.id);
  const hips = off.filter((j) => TURNS_FREELY.has(j.id) && !NEVER_STOPS.has(j.id)).map((j) => j.id);
  const yaw = off.filter((j) => NEVER_STOPS.has(j.id)).map((j) => j.id);
  if (far.length) {
    out.push({ level: 'block', key: 'check.far', ids: far });
  }
  if (hips.length) {
    out.push({ level: 'warn', key: 'check.hipOut', ids: hips });
  }
  if (yaw.length) {
    out.push({ level: 'warn', key: 'check.yawOut', ids: yaw });
  }
  if (near.length) {
    out.push({ level: 'warn', key: 'check.near', ids: near });
  }
  if (off.length === 0) {
    out.push({ level: 'ok', key: 'check.jointsOk' });
  }
  return out;
}
