// 模拟板子的遥控器这一页：对频（RX_BIND）和开关设置（SWITCHES）。
//
// 对频：松力时回 OK，然后遥控链路断 6 秒（接收机在对频），再"遥控器连上了"；上着力回 NOT_NOW / WALKING。
// 6 秒是编的：真接收机要等人在遥控器上点 Bind。
//
// 开关设置（SWITCHES），照 duck-onboard docs/protocol.md 的规矩：
// 失败回"类别 + 原因"：长度不对 LENGTH；上力时 WALKING；通道不能用、有相同的、给了走路模型 VALUE。
// 存成功才换用，存的次数不限。每个位置一个通道号，0 是没有开关。真板子上开关跟着模型走、空位置总是 0
// ，这里只按位置记。
// 存在片外 Flash 里，演示里"更新固件"以后还在（app 整页共用一个处理器）。

import { Op, Reply, Why } from '../../protocol/commands';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import type { SwitchChoice } from './protocol';
import { choiceProblem, MODEL_SLOTS, SWITCHES_SIZE, SWITCHES_VERSION } from './protocol';

const BIND_MS = 6000;
const none = new Uint8Array();

export class FakeRxBind implements SimHandler {
  readonly opcode = Op.RX_BIND;

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    if (payload.length) {
      return refuse(Why.MALFORMED);
    }
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    ctx.interruptRc(BIND_MS);
    return [Reply.OK, none];
  }
}

/** CH6、CH7、CH9–CH16 能用（第 n−1 位） */
const ALLOWED = [6, 7, 9, 10, 11, 12, 13, 14, 15, 16];
const ALLOWED_MASK = ALLOWED.reduce((m, n) => m | (1 << (n - 1)), 0);
/**
 * 演示板子上存着的开关：位置 1 的啄地 CH7（模型库推荐的）。真板子上开关跟着模型走；
 * 这里不知道哪个位置装着什么，只按位置记。
 */
export const DEMO_CHANNELS: SwitchChoice = [0, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

export class FakeSwitches implements SimHandler {
  readonly opcode = Op.SWITCHES;
  readonly version = SWITCHES_VERSION;
  channels: SwitchChoice = [...DEMO_CHANNELS];
  source = 1;

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    if (payload.length === 0) {
      return [Reply.OK, this.reply()];
    }
    if (payload.length !== MODEL_SLOTS) {
      return refuse(Why.MALFORMED);
    }
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    const chosen = [...payload];
    if (chosen.some((n) => n > 16) || choiceProblem(chosen, ALLOWED)) {
      return refuse(Why.VALUE);
    }
    this.channels = chosen;
    this.source = 1;
    return [Reply.OK, this.reply()];
  }

  private reply(): Uint8Array {
    const b = new Uint8Array(SWITCHES_SIZE);
    b.set([SWITCHES_VERSION, this.source]);
    b.set(this.channels, 2);
    new DataView(b.buffer).setUint16(2 + MODEL_SLOTS, ALLOWED_MASK, true);
    return b;
  }
}

export const createReceiverSim = (): SimHandler[] => [new FakeRxBind(), new FakeSwitches()];
