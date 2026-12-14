// 引导标定页面上的判断，纯函数：四步各自做到哪了、IMU 采样没通过时怎么说清楚、整机检查时"动没动"。
//
// IMU 的门槛是板子自己的（duck-onboard docs/protocol.md「IMU 两步怎么算」），没通过的原因是全协议那张原因表里的编号
// （protocol/commands.ts 的 Why）：
// IMU_TOO_FEW 样本不到 250 个；NOT_GRAVITY 加速度不在 0.85–1.15 g；BODY_MOVED 某一轴加速度抖动超过 0.02 g，或者有样本偏离平均方向超过 3°；
// ROTATING 某一轴角速度抖动超过 0.3 dps，或者平均角速度超过 2 dps；TILT 低头角度不在 10–50°；
// GYRO_DIFFERS 两步的陀螺仪平均值相差超过 0.35 dps；BAD_ROTATION 算出来的旋转没通过检查。
// 这一页对每个原因有更细的说法（量到多少、门槛多少、怎么办），词条是 imuFail.<原因编号>。

import { Why } from '../../protocol/commands';
import type { CalHeader, CalReport, ImuStep } from './protocol';
import { CalKind } from './protocol';
import type { CalibrationKey } from './strings';

// ---------- 四步各自做到哪了 ----------

export const GUIDE_STEPS = ['zero', 'level', 'nose', 'check'] as const;
export type GuideStep = (typeof GUIDE_STEPS)[number];

/** todo 还没做；stored 板上已经有保存的（以前做的）；done 这次连接里做完了 */
export type StepStatus = 'todo' | 'stored' | 'done';

export interface GuideProgress {
  /** 这次连接里保存过的种类（CalKind 的位） */
  saved: number;
  /** "重新标定 IMU"以后先不算数的姿势（bit0 放平，bit1 低头），重新采了才算 */
  ignorePoses: number;
  /** 这次连接里整机检查通过了 */
  checked: boolean;
}

export function stepStatus(header: CalHeader | undefined, progress: GuideProgress): Record<GuideStep, StepStatus> {
  const poses = (header?.imu_poses ?? 0) & ~progress.ignorePoses;
  const imuSaved = (progress.saved & CalKind.IMU) !== 0;
  const imuStored = header?.imu_source === 1 && progress.ignorePoses === 0;
  const imu = (bit: number): StepStatus => (imuSaved || poses & bit ? 'done' : imuStored ? 'stored' : 'todo');
  return {
    zero: progress.saved & CalKind.JOINTS ? 'done' : header?.joints_source === 1 ? 'stored' : 'todo',
    level: imu(1),
    // 低头这一步连同保存：两步都采好、也保存了才算做完
    nose: imuSaved ? 'done' : imuStored ? 'stored' : 'todo',
    check: progress.checked ? 'done' : 'todo',
  };
}

/**
 * 页面顶上的四步：安装支架、标定舵机、标定 IMU、测试结果。
 * 标定 IMU 里面有放平、低头两小步（GuideStep 的 level、nose），保存了才算做完。
 */
export const GUIDE_STAGES = ['bracket', 'servo', 'imu', 'test'] as const;
export type GuideStage = (typeof GUIDE_STAGES)[number];

/** 安装支架板子看不出来：用户点了"装好了"算做完；板上已经有保存的舵机零点，说明以前装过 */
export function stageStatus(steps: Record<GuideStep, StepStatus>, bracketed: boolean): Record<GuideStage, StepStatus> {
  return {
    bracket: bracketed || steps.zero === 'done' ? 'done' : steps.zero === 'stored' ? 'stored' : 'todo',
    servo: steps.zero,
    imu: steps.nose,
    test: steps.check,
  };
}

/** 打开页面时停在哪一步：第一个还没做的；都做过就停在测试结果 */
export function firstOpenStage(status: Record<GuideStage, StepStatus>): GuideStage {
  return GUIDE_STAGES.find((stage) => status[stage] === 'todo') ?? 'test';
}

// ---------- IMU 采样没通过：量到多少、门槛多少、怎么办 ----------

export const IMU_LIMITS = { samples: 250, accelLo: 0.85, accelHi: 1.15, accelStd: 0.02, angle: 3, gyroStd: 0.3, gyroMean: 2, noseLo: 10, noseHi: 50, gyroDiff: 0.35 } as const;

type Vars = Record<string, string | number>;

export interface ImuFailure {
  code: number;
  /** 量到了什么：词条和要填的数 */
  what: { key: CalibrationKey; vars?: Vars };
  /** 接在 what 后面的一句判断（慢慢歪了还是在抖） */
  tail?: CalibrationKey;
  /** 怎么办，按顺序 */
  fix: CalibrationKey[];
}

const norm = (v: readonly number[]) => Math.hypot(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
const f = (v: number, digits: number) => v.toFixed(digits);

/** 两步平均加速度方向的夹角（度）：低头那一步到底倾了多少 */
export function tiltBetween(level: ImuStep, nose: ImuStep): number | null {
  const a = norm(level.accel_g);
  const b = norm(nose.accel_g);
  if (a < 0.5 || b < 0.5) {
    return null;
  }
  const dot = level.accel_g.reduce((sum, v, i) => sum + v * (nose.accel_g[i] ?? 0), 0) / (a * b);
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
}

/** 这一步（或者低头以后的计算）为什么没通过；没有失败返回 null */
export function imuFailure(which: 'level' | 'nose', report: CalReport | undefined): ImuFailure | null {
  if (!report) {
    return null;
  }
  const step = which === 'level' ? report.level : report.nose;
  const code = step.state === 2 ? step.result : which === 'nose' && report.compute_state === 2 ? report.compute_result : 0;
  if (!code) {
    return null;
  }
  const L = IMU_LIMITS;
  const prop: CalibrationKey = which === 'nose' ? 'fix.propNose' : 'fix.propLevel';
  switch (code) {
    case Why.CAPTURE_TORQUE:
      return { code, what: { key: 'imuFail.112' }, fix: ['fix.limp'] };
    case Why.IMU_UNUSABLE:
      return { code, what: { key: 'imuFail.116' }, fix: ['fix.replug', 'fix.support'] };
    case Why.IMU_TOO_FEW:
      return { code, what: { key: 'imuFail.117', vars: { samples: step.samples, min: L.samples } }, fix: ['fix.again', 'fix.replugRetry'] };
    case Why.NOT_GRAVITY:
      return { code, what: { key: 'imuFail.118', vars: { g: f(norm(step.accel_g), 2), lo: L.accelLo, hi: L.accelHi } }, fix: [prop, 'fix.still'] };
    case Why.BODY_MOVED: {
      const tilted = step.max_angle_deg > L.angle;
      const shaky = step.accel_std_g > L.accelStd;
      return {
        code,
        what: { key: 'imuFail.119', vars: { angle: f(step.max_angle_deg, 1), limit: L.angle, std: f(step.accel_std_g, 3), stdLimit: L.accelStd } },
        tail: tilted && !shaky ? 'imuFail.119.slid' : tilted ? 'imuFail.119.both' : 'imuFail.119.shook',
        fix: ['fix.setFirst', prop, 'fix.still'],
      };
    }
    case Why.ROTATING: {
      const mean = norm(step.gyro_dps);
      const what: ImuFailure['what'] =
        mean > L.gyroMean
          ? { key: 'imuFail.120.turning', vars: { mean: f(mean, 2), limit: L.gyroMean } }
          : {
              key: 'imuFail.120.rocking',
              vars: {
                std: f(step.gyro_std_dps, 2),
                limit: L.gyroStd,
                level: report.level.state === 1 ? f(report.level.gyro_std_dps, 2) : '–',
                angle: f(step.max_angle_deg, 1),
              },
            };
      return { code, what, fix: [prop, which === 'nose' ? 'fix.jigSeated' : 'fix.still', 'fix.settle'] };
    }
    case Why.TILT: {
      const angle = report.nose_angle_deg > 0 ? report.nose_angle_deg : tiltBetween(report.level, report.nose);
      const low = angle !== null && angle < L.noseLo;
      return {
        code,
        what: { key: low ? 'imuFail.121.low' : 'imuFail.121.high', vars: { angle: angle === null ? '?' : f(angle, 0), lo: L.noseLo, hi: L.noseHi } },
        fix: [low ? 'fix.raise' : 'fix.lower', 'fix.straight'],
      };
    }
    case Why.GYRO_DIFFERS:
      return { code, what: { key: 'imuFail.122', vars: { diff: f(report.gyro_diff_dps, 2), limit: L.gyroDiff } }, fix: ['fix.resampleNose', 'fix.redoBoth'] };
    case Why.BAD_ROTATION:
      return { code, what: { key: 'imuFail.123' }, fix: ['fix.redoLevelThenNose'] };
    case Why.CANCELLED:
      return { code, what: { key: 'imuFail.124' }, fix: ['fix.setThenStart'] };
    default:
      return { code, what: { key: 'imuFail.other', vars: { code } }, fix: [prop, 'fix.still'] };
  }
}

/** 安装矩阵（按行排）偏离机身轴的横滚、俯仰、偏航，度 */
export function mountEulerDeg(m: readonly number[]): [number, number, number] {
  const d = (v: number) => (v * 180) / Math.PI;
  return [d(Math.atan2(m[7] ?? 0, m[8] ?? 1)), d(-Math.asin(Math.max(-1, Math.min(1, m[6] ?? 0)))), d(Math.atan2(m[3] ?? 0, m[0] ?? 1))];
}

// ---------- 整机检查：画面里的模型跟着真机动 ----------

/** 关节离开始时的位置转过这么多度，算动过 */
export const MOVED_DEG = 10;
/** 机身倾过这么多度，算倾过；回到这么多度以内算放平 */
export const TILTED_DEG = 20;
export const LEVEL_DEG = 8;
/** 转向：低于这个角速度当成陀螺仪的噪声（度/秒）；放平静止这么久以后慢慢回正（毫秒） */
const YAW_NOISE_DPS = 0.6;
const YAW_REST_MS = 2000;

const deg = (rad: number) => (rad * 180) / Math.PI;

/** 重力方向（机身坐标系，站平时是 [0, 0, -1]）→ 和竖直的夹角，以及向前（低头为正）、向侧面（左侧朝下为正）的分量，度 */
export function tiltOf(g: readonly number[]): { tilt: number; pitch: number; roll: number } {
  const [x = 0, y = 0, z = -1] = g;
  return { tilt: deg(Math.acos(Math.max(-1, Math.min(1, -z)))), pitch: deg(Math.atan2(x, -z)), roll: deg(Math.atan2(y, -z)) };
}

/** 整机检查要的一份读数：取自 STATUS */
export interface LiveSample {
  /** 板子的毫秒时钟 */
  now_ms: number;
  /** 重力方向，机身坐标系；没有 IMU 数据时为 null */
  grav: readonly number[] | null;
  /** 角速度，机身坐标系，rad/s */
  gyro_rad: readonly number[];
  /** 十五个关节的角度（度，零点姿势是 0），按舵机编号；没有关节表时为 null */
  deg: Readonly<Record<number, number>> | null;
}

export interface LiveView {
  /** 归一化的重力方向，画面里的模型按它倾 */
  grav: [number, number, number] | null;
  tilt: { pitch: number; roll: number; yaw: number } | null;
  deg: Readonly<Record<number, number>> | null;
  /** 动过的关节（舵机编号） */
  moved: number[];
  tilted: boolean;
  /** 十五个关节都动过、也倾过了 */
  passed: boolean;
}

/**
 * 一边读一边记：哪些关节动过、机身倾过没有、相对的转向（陀螺仪绕竖直方向的角速度累加，会漂，放平静止以后自己回正）。
 * 不看墙上的钟，只看板子的时钟，Node 里能直接测。
 */
export class LiveTracker {
  private readonly base: Record<number, number> = {};
  private readonly seen = new Set<number>();
  private sawTilt = false;
  private yaw = 0;
  private lastMs: number | null = null;
  private restSince: number | null = null;

  constructor(private readonly joints: readonly number[]) {}

  feed(sample: LiveSample): LiveView {
    let grav: LiveView['grav'] = null;
    let tilt: LiveView['tilt'] = null;
    const n = sample.grav ? norm(sample.grav) : 0;
    if (sample.grav && Number.isFinite(n) && n >= 0.5) {
      grav = [(sample.grav[0] ?? 0) / n, (sample.grav[1] ?? 0) / n, (sample.grav[2] ?? 0) / n];
      const t = tiltOf(grav);
      // 机身的"上"是重力的反方向：绕它的角速度就是转向的快慢
      const rate = -deg((sample.gyro_rad[0] ?? 0) * grav[0] + (sample.gyro_rad[1] ?? 0) * grav[1] + (sample.gyro_rad[2] ?? 0) * grav[2]);
      // 隔了很久才来的一份不累加
      const dt = this.lastMs === null ? 0 : Math.min(Math.max((sample.now_ms - this.lastMs) / 1000, 0), 0.5);
      this.lastMs = sample.now_ms;
      const turning = Math.abs(rate) >= YAW_NOISE_DPS;
      if (turning) {
        this.yaw += rate * dt;
      }
      if (!turning && t.tilt < LEVEL_DEG) {
        this.restSince ??= sample.now_ms;
        if (sample.now_ms - this.restSince > YAW_REST_MS) {
          this.yaw *= 0.9;
        }
      } else {
        this.restSince = null;
      }
      if (t.tilt >= TILTED_DEG) {
        this.sawTilt = true;
      }
      tilt = { pitch: Math.round(t.pitch), roll: Math.round(t.roll), yaw: Math.round(this.yaw) };
    }
    if (sample.deg) {
      for (const id of this.joints) {
        const value = sample.deg[id];
        if (value === undefined) {
          continue;
        }
        this.base[id] ??= value;
        if (Math.abs(value - this.base[id]!) >= MOVED_DEG) {
          this.seen.add(id);
        }
      }
    }
    const moved = this.joints.filter((id) => this.seen.has(id));
    return { grav, tilt, deg: sample.deg, moved, tilted: this.sawTilt, passed: moved.length === this.joints.length && this.sawTilt };
  }

  /** 相对的转向，度，从上面看逆时针为正 */
  get heading(): number {
    return this.yaw;
  }
}

/**
 * 演示里没有真机可以动：按时间给出一段"有人把每个关节转一转、再前后左右倾一倾"的读数。
 * t 是开始以后的秒数；每个关节 1 秒，接着向前、向后、向左、向右各倾一次。
 */
export function demoMotion(joints: readonly number[], t: number): LiveSample {
  const swing = (u: number) => (u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0);
  const degById: Record<number, number> = {};
  joints.forEach((id, k) => {
    degById[id] = 24 * swing(t - k);
  });
  const t2 = t - joints.length;
  const pitch = (28 * (swing(t2 / 2) - swing(t2 / 2 - 1)) * Math.PI) / 180;
  const roll = (24 * (swing(t2 / 2 - 2) - swing(t2 / 2 - 3)) * Math.PI) / 180;
  const gx = Math.sin(pitch);
  const gy = Math.sin(roll);
  return { now_ms: Math.round(t * 1000), grav: [gx, gy, -Math.sqrt(Math.max(0, 1 - gx * gx - gy * gy))], gyro_rad: [0, 0, 0], deg: degById };
}

/** 演示的那段动作有多长，秒 */
export const demoMotionSeconds = (joints: readonly number[]): number => joints.length + 8;
