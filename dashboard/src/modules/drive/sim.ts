// 模拟板子怎么回答 DRIVE：照 duck-onboard 走路状态机里"网页遥控器"的规矩，简化成演示够用的样子。
//
// - 松力时网页的站起先要关一次才算数；之后打开，摇杆回中就站起（3 秒），然后走；摇杆没回中拒绝（停止原因 9），
//   没有能用的走路模型（STATUS 的"可以启动"是假的，片外 Flash 位置 0 空着或者坏了）拒绝（10），和固件一样先查摇杆；
// - 这一次是网页让它站起的：1 秒没收到 DRIVE 松力（停止原因 14），站起关了松力（15），收到松力（DISARM）就结束；
// - 走了 1 秒以后动作开关才算数，要先关后开；动作是哪个位置的、做多久、要不要摇杆回中，照那个位置的模型的参数
//   （ctx.slotAction）；按住的动作开着就一直做，关了 1 秒后接着走；
// - 不是网页让它站起的（演示加了 &walk，算遥控器让它走的）：回复说遥控器在控制，网页的内容不管用。
// 回复是一份 STATUS，和这一刻读 STATUS 回的一样（ctx.status()）。
// 时间都是编的，不是真板实测；真的规矩、真的拒绝原因在固件里。

import { Op, Reply, Why } from '../../protocol/commands';
import { BusUser, decodeStatus, DuckState } from '../../protocol/status';
import type { SimAction, SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import type { DriveInput } from './protocol';
import { decodeDriveRequest, STICK_DEADZONE, sticksCentred } from './protocol';

const LOST_MS = 1000;
const STAND_UP_MS = 3000;
const LIMP: ReadonlySet<number> = new Set([DuckState.BOOT, DuckState.LIMP, DuckState.STOPPED]);

const STOP_STICKS = 9;
const STOP_NOT_READY = 10;
const STOP_LOST = 14;
const STOP_OFF = 15;

export class FakeDrive implements SimHandler {
  readonly opcode = Op.DRIVE;
  /** 2：回复是一份 STATUS；3：按位置点动作 */
  readonly version = 1;
  private input: DriveInput | null = null;
  private at = -Infinity;
  /** 网页的站起开关从上次停下（或开机）以后关过 */
  private armed = false;
  /** 这一次是网页让它站起的 */
  private driving = false;
  /** 现在这个状态从什么时候开始 */
  private since = 0;
  /** 这一段走路从什么时候开始；各动作开关在那以后关过 */
  private walkSince = 0;
  /** 哪些位置的开关在这段走路里见过关 */
  private switchOff = new Set<number>();
  /** 在做的动作：哪个位置、怎么跑，按住的什么时候松开的 */
  private acting: { slot: number; action: SimAction } | null = null;
  private releasedAt: number | null = null;

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    const input = decodeDriveRequest(payload);
    if (!input) {
      return refuse(payload.length === 5 ? Why.VALUE : Why.MALFORMED);
    }
    this.input = input;
    this.at = ctx.now;
    this.tick(ctx);
    return [Reply.OK, ctx.status()];
  }

  disarmed(): void {
    this.end();
  }

  status() {
    if (!this.driving || !this.input) {
      return {};
    }
    const bus_user = BusUser.THIS_DRIVES;
    // STATUS 里的指令：照遥控器的死区和限速（往前 0.2、往后 0.18、横移 0.25、转 0.8，过了死区才动）
    const axis = (v: number, lo: number, hi: number) => {
      const m = Math.abs(v);
      return m < STICK_DEADZONE ? 0 : Math.sign(v) * (lo + ((hi - lo) * (m - STICK_DEADZONE)) / (1 - STICK_DEADZONE));
    };
    const i = this.input;
    return {
      cmd: [axis(i.forward, 0.2, i.forward >= 0 ? 0.2 : 0.18), axis(i.left, 0.15, 0.25), axis(i.turn, 0.6, 0.8)],
      mouth_deg: i.mouth ? 30 : 0,
      bus_user,
      action_slot: this.acting?.slot ?? 0,
    };
  }

  tick(ctx: SimContext): void {
    const fresh = this.input !== null && ctx.now - this.at <= LOST_MS;
    const input = this.input;
    const state = ctx.state();
    if (this.driving) {
      if (LIMP.has(state)) {
        this.end(); // 松力（DISARM）
      } else if (!fresh || !input) {
        this.stop(ctx, STOP_LOST);
      } else if (!input.on) {
        this.stop(ctx, STOP_OFF);
      } else {
        this.advance(ctx, input, state);
      }
      return;
    }
    if (!LIMP.has(state) || !fresh || !input) {
      return;
    }
    if (!input.on) {
      this.armed = true;
      if (state !== DuckState.LIMP) {
        ctx.setState(DuckState.LIMP);
      }
      return;
    }
    if (!this.armed) {
      return;
    }
    if (!sticksCentred(input)) {
      this.armed = false;
      ctx.setState(DuckState.STOPPED, STOP_STICKS);
      return;
    }
    if (!decodeStatus(ctx.status()).ready) {
      this.armed = false;
      ctx.setState(DuckState.STOPPED, STOP_NOT_READY);
      return;
    }
    this.driving = true;
    this.enter(ctx, DuckState.STANDING_UP);
  }

  private advance(ctx: SimContext, input: DriveInput, state: number): void {
    const elapsed = ctx.now - this.since;
    for (let slot = 1; slot < 16; ++slot) {
      if (input.action !== slot) {
        this.switchOff.add(slot);
      }
    }
    switch (state) {
      case DuckState.STANDING_UP:
        if (elapsed >= STAND_UP_MS) {
          this.walk(ctx);
        }
        return;
      case DuckState.WALKING: {
        // 开关见过关以后打开算一次（走起来不到 1 秒的那次作废，要再关一次），和固件的 switch_requested 一样
        const slot = input.action;
        if (slot === 0 || !this.switchOff.has(slot)) {
          return;
        }
        this.switchOff.delete(slot);
        const action = ctx.slotAction(slot);
        const early = ctx.now - this.walkSince < 1000;
        if (action && action.byHand && !early && sticksCentred(input)) {
          this.acting = { slot, action };
          this.releasedAt = null;
          this.enter(ctx, DuckState.ACTING);
        }
        return;
      }
      case DuckState.ACTING: {
        const acting = this.acting;
        if (!acting) {
          this.walk(ctx);
          return;
        }
        if (acting.action.hold) {
          if (input.action === acting.slot) {
            this.releasedAt = null;
          } else {
            this.releasedAt ??= ctx.now;
            if (ctx.now - this.releasedAt >= acting.action.ms) {
              this.walk(ctx);
            }
          }
        } else if (elapsed >= acting.action.ms) {
          this.walk(ctx);
        }
        return;
      }
      default:
        return;
    }
  }

  private enter(ctx: SimContext, state: number): void {
    this.since = ctx.now;
    ctx.setState(state, state === DuckState.STANDING_UP ? 0 : undefined);
  }

  private walk(ctx: SimContext): void {
    this.enter(ctx, DuckState.WALKING);
    this.walkSince = ctx.now;
    this.acting = null;
    this.switchOff = new Set();
  }

  private stop(ctx: SimContext, reason: number): void {
    ctx.setState(DuckState.STOPPED, reason);
    this.end();
  }

  /** 这一次结束：下次网页的站起又要先关一次 */
  private end(): void {
    this.driving = false;
    this.armed = false;
    this.acting = null;
  }
}

export const createDriveSim = (): SimHandler[] => [new FakeDrive()];
