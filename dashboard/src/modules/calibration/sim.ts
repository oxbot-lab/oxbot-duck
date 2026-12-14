// 模拟板子的 CALIBRATE：按 duck-onboard docs/protocol.md 的规则走
// "采样 → 预览 → 保存"，没做成回的是失败（类别 + 原因）：上着力 WALKING、正在采样 SAMPLING、没有可以保存的预览 NO_PREVIEW……；
// 采样的进度是回复开头的那一块（protocol/progress.ts），没成的原因和采样报告里的结果是同一张表里的编号。
// 结果是编出来的（关节零点取当前读数、IMU 算出一个小角度的安装矩阵），只为演示和测试页面流程。
// "固件里编的默认标定"是模拟板子的关节表（sim/fakeDuck.ts 的 DEMO_CALIBRATION）。

import type { WhyCode } from '../../protocol/commands';
import { Op, Reply, Why } from '../../protocol/commands';
import { PROGRESS_BYTES, ProgressState } from '../../protocol/progress';
import type { SimJointCalibration } from '../../sim/encode';
import { DEMO_CALIBRATION } from '../../sim/fakeDuck';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import { CALIBRATE_VERSION, CalKind, SampleKind } from './protocol';

const SampleState = ProgressState;

const JOINT_MS = 950;
const IMU_MS = 10_000;
const STRAIGHT_LEG_DEG: Record<number, number> = { 2: -58.3897, 3: -58.3897, 7: 58.3897, 8: 58.3897 };

interface CalSet {
  joints: SimJointCalibration[];
  mount: number[];
  bias: number[];
}

interface ImuStepSim {
  samples: number;
  state: number;
  result: number;
  accel: number[];
}

export interface CalibratorHooks {
  /** 现在的关节原始读数，总线顺序 */
  positions(): number[];
  /** 机器鸭松力、没有主机占着总线 */
  limp(): boolean;
  now(): number;
}

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const copySet = (s: CalSet): CalSet => ({ joints: s.joints.map((j) => ({ ...j })), mount: [...s.mount], bias: [...s.bias] });

export class FakeCalibrator {
  private readonly defaults: CalSet;
  private active: CalSet;
  private preview: CalSet;
  private previewKinds = 0;
  private imuPoses = 0;
  private sources = [0, 0];
  private storage = 0;
  private storedJoints = 0;
  private sample = { kind: 0, state: 0, result: 0, startedAt: 0, totalMs: 0, mask: 0, pose: 0 };
  private report = {
    jointsState: 0,
    jointsResult: 0,
    jointsPose: 0,
    jointsMask: 0,
    joints: [] as { median: number; spread: number; zero: number; lo: number; hi: number; flags: number }[],
    level: { samples: 0, state: 0, result: 0, accel: [0, 0, 0] } as ImuStepSim,
    nose: { samples: 0, state: 0, result: 0, accel: [0, 0, 0] } as ImuStepSim,
    computeState: 0,
    computeResult: 0,
    noseAngle: 0,
    gyroDiff: 0,
  };

  constructor(
    compiled: readonly SimJointCalibration[],
    private readonly hooks: CalibratorHooks,
  ) {
    this.defaults = { joints: compiled.map((j) => ({ ...j })), mount: [...IDENTITY], bias: [0.21, -0.12, 0.05] };
    this.active = copySet(this.defaults);
    this.preview = copySet(this.defaults);
  }

  handle(payload: Uint8Array): SimReply {
    this.tick();
    const sub = payload[0];
    // 4 是设关节（直接给一个零点）：配置器不发，模拟板子也不做
    const lengths: Record<number, number> = { 0: 2, 1: 4, 2: 1, 3: 1, 5: 6, 6: 2, 7: 1 };
    if (sub === undefined) {
      return refuse(Why.MALFORMED);
    }
    if (lengths[sub] === undefined) {
      return refuse(Why.MALFORMED);
    }
    if (lengths[sub] !== payload.length) {
      return refuse(Why.MALFORMED);
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const running = this.sample.state === SampleState.RUNNING;
    // 采样、保存、恢复出厂现在不行的原因：机器鸭上着力，或者有采样正在进行
    const busy: WhyCode | null = !this.hooks.limp() ? Why.WALKING : running ? Why.SAMPLING : null;
    switch (sub) {
      case 0: {
        const what = payload[1]!;
        if (what > 3) {
          return refuse(Why.VALUE);
        }
        return [Reply.OK, this.reply(what)];
      }
      case 1: {
        const mask = view.getUint16(1, true);
        const pose = payload[3]!;
        if (mask < 1 || mask > 0x7fff || pose > 1) {
          return refuse(Why.VALUE);
        }
        if (busy) {
          return refuse(busy);
        }
        this.startSample(SampleKind.JOINTS, JOINT_MS, mask, pose);
        Object.assign(this.report, { jointsState: 0, jointsResult: 0, jointsPose: pose, jointsMask: mask, joints: [] });
        return [Reply.OK, this.reply()];
      }
      case 2:
      case 3: {
        if (busy) {
          return refuse(busy);
        }
        this.startSample(sub === 2 ? SampleKind.IMU_LEVEL : SampleKind.IMU_NOSE, IMU_MS, 0, 0);
        const step = sub === 2 ? this.report.level : this.report.nose;
        Object.assign(step, { samples: 0, state: 0, result: 0 });
        this.imuPoses &= ~(sub === 2 ? 1 : 2);
        return [Reply.OK, this.reply()];
      }
      case 5: {
        const kinds = payload[1]!;
        if (kinds < 1 || kinds > 3) {
          return refuse(Why.VALUE);
        }
        if (busy) {
          return refuse(busy);
        }
        if (kinds & ~this.previewKinds) {
          return refuse(Why.ORDER);
        }
        if (kinds & CalKind.JOINTS) {
          this.active.joints = this.preview.joints.map((j) => ({ ...j }));
          this.storedJoints |= this.report.jointsMask;
          this.sources[0] = 1;
        }
        if (kinds & CalKind.IMU) {
          this.active.mount = [...this.preview.mount];
          this.active.bias = [...this.preview.bias];
          this.sources[1] = 1;
        }
        this.previewKinds &= ~kinds;
        this.storage = 1;
        return [Reply.OK, this.reply()];
      }
      case 6: {
        const kinds = payload[1]!;
        if (kinds < 1 || kinds > 3) {
          return refuse(Why.VALUE);
        }
        if (busy) {
          return refuse(busy);
        }
        if (kinds & CalKind.JOINTS) {
          this.active.joints = this.defaults.joints.map((j) => ({ ...j }));
          this.storedJoints = 0;
          this.sources[0] = 0;
        }
        if (kinds & CalKind.IMU) {
          this.active.mount = [...this.defaults.mount];
          this.active.bias = [...this.defaults.bias];
          this.sources[1] = 0;
        }
        return [Reply.OK, this.reply()];
      }
      default: {
        if (running) {
          this.finish(SampleState.FAILED, Why.CANCELLED);
        }
        return [Reply.OK, this.reply()];
      }
    }
  }

  private startSample(kind: number, totalMs: number, mask: number, pose: number): void {
    this.sample = { kind, state: SampleState.RUNNING, result: 0, startedAt: this.hooks.now(), totalMs, mask, pose };
  }

  private elapsed(): number {
    return Math.min(this.sample.totalMs, Math.round(this.hooks.now() - this.sample.startedAt));
  }

  /** 到点就把采样做完 */
  private tick(): void {
    if (this.sample.state !== SampleState.RUNNING) {
      return;
    }
    if (!this.hooks.limp()) {
      this.finish(SampleState.FAILED, Why.CAPTURE_TORQUE);
      return;
    }
    if (this.elapsed() < this.sample.totalMs) {
      return;
    }
    if (this.sample.kind === SampleKind.JOINTS) {
      this.finishJoints();
    } else {
      this.finishImu(this.sample.kind === SampleKind.IMU_LEVEL);
    }
  }

  private finish(state: number, result: number): void {
    this.sample.state = state;
    this.sample.result = result;
    this.sample.totalMs = Math.max(this.sample.totalMs, 1);
  }

  private finishJoints(): void {
    const positions = this.hooks.positions();
    const { mask, pose } = this.sample;
    const base = this.active.joints;
    this.report.joints = base.map((j, k) => {
      if (!(mask & (1 << k))) {
        return { median: 0, spread: 0, zero: 0, lo: 0, hi: 0, flags: 0 };
      }
      const median = positions[k] ?? j.zero;
      const refDeg = pose === 1 ? (STRAIGHT_LEG_DEG[k] ?? 0) : 0;
      const zero = Math.round(median - (refDeg * j.sign * 4095) / 360);
      const compiled = this.defaults.joints[k]!;
      const shift = zero - compiled.zero;
      const lo = Math.max(0, compiled.lo + shift);
      const hi = Math.min(4095, compiled.hi + shift);
      const clamped = compiled.lo + shift < 0 || compiled.hi + shift > 4095 ? 16 : 0;
      return { median, spread: 3 + (k % 4), zero, lo, hi, flags: 1 | clamped };
    });
    this.preview.joints = base.map((j, k) => {
      const s = this.report.joints[k]!;
      return mask & (1 << k) ? { ...j, zero: s.zero, lo: s.lo, hi: s.hi } : { ...j };
    });
    this.previewKinds |= CalKind.JOINTS;
    Object.assign(this.report, { jointsState: 1, jointsResult: 0 });
    this.sample.state = SampleState.DONE;
  }

  private finishImu(level: boolean): void {
    const step = level ? this.report.level : this.report.nose;
    const nose = (30 * Math.PI) / 180;
    step.samples = 1000;
    step.state = 1;
    step.result = 0;
    step.accel = level ? [0.012, -0.021, 0.9998] : [-Math.sin(nose), -0.02, Math.cos(nose)];
    this.imuPoses |= level ? 1 : 2;
    this.sample.state = SampleState.DONE;
    if (this.imuPoses === 3) {
      // 编一个约 1.4° 的安装偏差
      const a = 0.024;
      this.preview.mount = [Math.cos(a), 0, -Math.sin(a), 0, 1, 0, Math.sin(a), 0, Math.cos(a)];
      this.preview.bias = [0.18, -0.09, 0.04];
      this.previewKinds |= CalKind.IMU;
      Object.assign(this.report, { computeState: 1, computeResult: 0, noseAngle: 30.2, gyroDiff: 0.06 });
    }
  }

  /** 回复：21 字节的头（进度 + 标定的状态），读的时候再接一份标定（177 字节）或者采样报告（260 字节） */
  private reply(read?: number): Uint8Array {
    const extra = read === undefined ? 0 : read === 3 ? 260 : 177;
    const out = new Uint8Array(21 + extra);
    const v = new DataView(out.buffer);
    const running = this.sample.state === SampleState.RUNNING;
    const elapsed = this.sample.kind ? this.elapsed() : 0;
    out.set([CALIBRATE_VERSION, this.sample.state, this.sample.state === SampleState.FAILED ? this.sample.result : 0, this.sample.kind]);
    v.setUint32(4, running ? elapsed : this.sample.kind ? this.sample.totalMs : 0, true);
    v.setUint32(8, this.sample.totalMs, true);
    const h = PROGRESS_BYTES;
    out.set([this.storage, ...this.sources, this.previewKinds, this.imuPoses], h);
    v.setUint16(h + 5, this.sample.kind === SampleKind.JOINTS ? Math.min(20, 1 + Math.floor(elapsed / 50)) : Math.floor(elapsed / 10), true);
    v.setUint16(h + 7, this.storedJoints, true);
    if (read === undefined) {
      return out;
    }
    const o = 21;
    if (read === 3) {
      const r = this.report;
      out.set([r.jointsState, r.jointsResult, r.jointsPose], o);
      v.setUint16(o + 3, r.jointsMask, true);
      r.joints.forEach((j, k) => {
        const p = o + 5 + 11 * k;
        v.setInt16(p, j.median, true);
        v.setUint16(p + 2, j.spread, true);
        v.setInt16(p + 4, j.zero, true);
        v.setInt16(p + 6, j.lo, true);
        v.setInt16(p + 8, j.hi, true);
        out[p + 10] = j.flags;
      });
      [r.level, r.nose].forEach((s, i) => {
        const p = o + 170 + 40 * i;
        v.setUint16(p, s.samples, true);
        out[p + 2] = s.state;
        out[p + 3] = s.result;
        s.accel.forEach((a, k) => v.setFloat32(p + 4 + 4 * k, a, true));
        v.setFloat32(p + 28, s.state ? 0.004 : 0, true);
        v.setFloat32(p + 32, s.state ? 0.08 : 0, true);
        v.setFloat32(p + 36, s.state ? 0.6 : 0, true);
      });
      out[o + 250] = r.computeState;
      out[o + 251] = r.computeResult;
      v.setFloat32(o + 252, r.noseAngle, true);
      v.setFloat32(o + 256, r.gyroDiff, true);
      return out;
    }
    const set = read === 0 ? this.active : read === 1 ? this.defaults : this.preview;
    const kinds = read === 2 ? this.previewKinds : 3;
    out[o] = kinds;
    v.setUint32(o + 1, read === 2 ? 0 : this.sources[0] ? 20261116 : 20261113, true);
    v.setUint32(o + 5, this.sources[1] && read === 0 ? 0x5a17c0de : 0xba6f3d5c, true);
    if (read !== 2 || kinds & CalKind.JOINTS) {
      set.joints.forEach((j, k) => {
        const p = o + 9 + 8 * k;
        out[p] = j.id;
        v.setInt8(p + 1, j.sign);
        v.setUint16(p + 2, j.zero, true);
        v.setUint16(p + 4, j.lo, true);
        v.setUint16(p + 6, j.hi, true);
      });
    }
    if (read !== 2 || kinds & CalKind.IMU) {
      set.mount.forEach((m, k) => v.setFloat32(o + 129 + 4 * k, m, true));
      set.bias.forEach((b, k) => v.setFloat32(o + 165 + 4 * k, b, true));
    }
    return out;
  }
}

/** 交给模拟板子的处理器：每次回答时从模拟板子拿关节读数、松力和时钟 */
export class FakeCalibrate implements SimHandler {
  readonly opcode = Op.CALIBRATE;
  readonly version = CALIBRATE_VERSION;
  private ctx: SimContext | null = null;
  readonly calibrator = new FakeCalibrator(DEMO_CALIBRATION, {
    positions: () => this.ctx!.positions(),
    limp: () => this.ctx!.limp,
    now: () => this.ctx!.now,
  });

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    this.ctx = ctx;
    return this.calibrator.handle(payload);
  }
}

export const createCalibrationSim = (): SimHandler[] => [new FakeCalibrate()];
