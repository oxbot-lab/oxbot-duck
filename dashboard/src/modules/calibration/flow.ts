// 标定的流程，照 duck-onboard docs/protocol.md「一次完整的流程」：
// 读 0、读 1 看现在的 → 开始采样 → 按端点的节奏读 3，等进度不再是"进行中"（protocol/progress.ts 的 waitDone，
// 和装模型等擦除是同一个）→ 读 2 看预览 → 保存 → 再读 0。
// 离开页面时采样在板子上照常进行；回来时读 3 发现还在采，就接着等。
//
// 不用 React：状态放在一个 zustand 仓库里，页面订阅它；Node 里能直接对模拟板子测（test/modules/calibration.test.ts）。

import { createStore } from 'zustand/vanilla';
import { Reply, replyOf } from '../../protocol/commands';
import type { BoardReason, Failure } from '../../protocol/errors';
import { failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import { ProgressState, waitDone } from '../../protocol/progress';
import type { CalReply } from './protocol';
import { CalRead, calibrateRequest, todayYmd } from './protocol';
import type { CalibrationKey } from './strings';

export interface CalMessage {
  tone: 'ok' | 'error' | 'warn';
  key: CalibrationKey;
  vars?: Record<string, string | number>;
  /** 板子说的原因（失败的回复，或者采样后来没成的原因）：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

export interface CalibrationState {
  active: CalReply | null;
  defaults: CalReply | null;
  preview: CalReply | null;
  report: CalReply | null;
  /** 最近一次回复的公共头：存储状态、预览、采样进度都看它 */
  latest: CalReply | null;
  working: boolean;
  message: CalMessage | null;
}

export interface CalibrationActions {
  startJoints(mask: number, pose: number): Promise<void>;
  startImu(step: 'level' | 'nose'): Promise<void>;
  cancel(): Promise<void>;
  save(kinds: number): Promise<void>;
  reset(kinds: number): Promise<void>;
}

export interface CalibrationLink {
  /** 发一条 CALIBRATE、解回复（queries.ts 的 askCalibrate） */
  ask(payload: Uint8Array): Promise<CalReply>;
  /** 正在用的标定变了（保存、恢复出厂）：让核心重读关节表，概览页、舵机页的角度用新表 */
  jointTableChanged(): Promise<void>;
  /** 采样中多久读一次进度（session.timing.pollEveryMs） */
  pollEveryMs: number;
  sleep?(ms: number): Promise<void>;
  /** 今天，年月日（20261116），保存时写进记录 */
  today?(): number;
}

export const INITIAL_CALIBRATION: CalibrationState = {
  active: null,
  defaults: null,
  preview: null,
  report: null,
  latest: null,
  working: false,
  message: null,
};

export class CalibrationFlow implements CalibrationActions {
  readonly store = createStore<CalibrationState>()(() => INITIAL_CALIBRATION);
  private alive = false;
  private polling: Promise<void> | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly today: () => number;

  constructor(private readonly link: CalibrationLink) {
    this.sleep = link.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.today = link.today ?? (() => todayYmd());
  }

  /** 页面打开：读一遍现在的；板上还在采样就接着轮询 */
  start(): Promise<void> {
    this.alive = true;
    return this.refresh().catch(this.fail);
  }

  /** 页面离开：不再更新、停止轮询（板子上的采样照常进行） */
  dispose(): void {
    this.alive = false;
  }

  /** 正在进行的轮询（没有就是已经完成的） */
  sampling(): Promise<void> {
    return this.polling ?? Promise.resolve();
  }

  startJoints(mask: number, pose: number): Promise<void> {
    return this.startSample(calibrateRequest.sampleJoints(mask, pose));
  }

  startImu(step: 'level' | 'nose'): Promise<void> {
    return this.startSample(step === 'level' ? calibrateRequest.imuLevel() : calibrateRequest.imuNose());
  }

  cancel(): Promise<void> {
    return this.run(async () => void (await this.call(calibrateRequest.cancel())));
  }

  save(kinds: number): Promise<void> {
    return this.store_(calibrateRequest.save(kinds, this.today()), 'cal.save.done');
  }

  reset(kinds: number): Promise<void> {
    return this.store_(calibrateRequest.reset(kinds), 'cal.reset.done');
  }

  /**
   * 保存、恢复出厂。板子回了公共头就是做成了；没做成回的是失败，
   * 这时存储和正在用的标定都还是原来的，按原因说。
   */
  private store_(payload: Uint8Array, done: CalibrationKey): Promise<void> {
    return this.run(async () => {
      try {
        await this.call(payload);
      } catch (error) {
        if (!(error instanceof ReplyError)) {
          throw error;
        }
        this.set({ message: { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'cal.save.failed', reason: reasonOf(error) } });
        return;
      }
      await this.afterChange();
      this.set({ message: { tone: 'ok', key: done } });
    });
  }

  private set(patch: Partial<CalibrationState>): void {
    if (this.alive) {
      this.store.setState(patch);
    }
  }

  private readonly fail = (error: unknown): void => {
    if (error instanceof ReplyError) {
      this.set({ message: { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'cal.refused', reason: reasonOf(error) } });
    } else {
      this.set({ message: { tone: 'error', key: 'cal.error', failure: failureOf(error) } });
    }
  };

  private async call(payload: Uint8Array): Promise<CalReply> {
    const reply = await this.link.ask(payload);
    this.set({ latest: reply });
    return reply;
  }

  private async readPreview(): Promise<void> {
    this.set({ preview: await this.call(calibrateRequest.read(CalRead.PREVIEW)) });
  }

  private async refresh(): Promise<void> {
    const active = await this.call(calibrateRequest.read(CalRead.ACTIVE));
    const defaults = await this.call(calibrateRequest.read(CalRead.DEFAULTS));
    const report = await this.call(calibrateRequest.read(CalRead.REPORT));
    if (!this.alive) {
      return;
    }
    this.set({ active, defaults, report });
    await this.readPreview();
    if (report.header.progress.state === ProgressState.RUNNING) {
      void this.pollSample(report);
    }
  }

  /** 等这次采样结束：first 是开始那一步、或者上一次读 3 的回复，还在采就隔一会儿读 3 */
  private pollSample(first: CalReply): Promise<void> {
    this.polling ??= (async () => {
      try {
        const r = await waitDone(first, () => this.call(calibrateRequest.read(CalRead.REPORT)), {
          progress: (reply) => reply.header.progress,
          everyMs: this.link.pollEveryMs,
          sleep: this.sleep,
          seen: (reply) => this.set({ report: reply }),
          stop: () => !this.alive,
        });
        if (!r) {
          return; // 页面关了：板子上照常采，回来时接着等
        }
        const { state, why } = r.header.progress;
        if (state === ProgressState.FAILED) {
          // 采样后来没成：原因是全协议那张表里的编号
          this.set({ message: { tone: 'error', key: 'cal.failed', reason: { status: replyOf(why), why } } });
        }
        await this.readPreview();
      } catch (error) {
        this.fail(error);
      } finally {
        this.polling = null;
      }
    })();
    return this.polling;
  }

  private startSample(payload: Uint8Array): Promise<void> {
    return this.run(async () => {
      void this.pollSample(await this.call(payload));
    });
  }

  /** 保存、恢复出厂以后：正在用的标定变了，重新读，也让核心重读关节表 */
  private async afterChange(): Promise<void> {
    await this.refresh();
    await this.link.jointTableChanged();
  }

  private async run(body: () => Promise<void>): Promise<void> {
    this.set({ working: true, message: null });
    try {
      await body();
    } catch (error) {
      this.fail(error);
    } finally {
      this.set({ working: false });
    }
  }
}
