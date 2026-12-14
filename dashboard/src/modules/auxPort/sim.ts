// 模拟板子的 GPS 插座设置（AUX_PORT），照 duck-onboard docs/protocol.md 的规矩：
// 失败回"类别 + 原因"：长度不对 MALFORMED；用途或波特率不合规矩 VALUE；上力时 WALKING。
// 保存次数不限。
// 存成功只改"保存的"，"现在用的"要到板子重启才变。
// 演示的板子开机时是语音板（新机器鸭的默认），所以声音那一页能用；演示里板子不会重启，"现在用的"一直是它。

import { Op, Reply, Why } from '../../protocol/commands';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import { AUX_PORT_HEAD, AUX_PORT_VERSION, Role } from './protocol';

/** 固件给开发板的六档波特率（duck-onboard src/storage/aux_port.c） */
export const SIM_BAUDS = [115200, 230400, 460800, 921600, 1000000, 1500000] as const;

export class FakeAuxPort implements SimHandler {
  readonly opcode = Op.AUX_PORT;
  readonly version = AUX_PORT_VERSION;
  role: number = Role.AUDIO;
  baud = 0;
  savedRole: number = Role.AUDIO;
  savedBaud = 0;
  source = 0;

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    if (payload.length === 0) {
      return [Reply.OK, this.reply()];
    }
    if (payload.length !== 5) {
      return refuse(Why.MALFORMED);
    }
    const role = payload[0]!;
    const baud = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(1, true);
    const sensible = role === Role.COMPUTER ? (SIM_BAUDS as readonly number[]).includes(baud) : (role === Role.UNUSED || role === Role.AUDIO) && baud === 0;
    if (!sensible) {
      return refuse(Why.VALUE);
    }
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    this.savedRole = role;
    this.savedBaud = baud;
    return [Reply.OK, this.reply()];
  }

  /** 板子重启：保存的开始用 */
  restart(): void {
    this.role = this.savedRole;
    this.baud = this.savedBaud;
    this.source = 1;
  }

  private reply(): Uint8Array {
    const b = new Uint8Array(AUX_PORT_HEAD + 4 * SIM_BAUDS.length);
    const view = new DataView(b.buffer);
    b.set([AUX_PORT_VERSION, this.role, this.savedRole, this.source]);
    view.setUint32(4, this.baud, true);
    view.setUint32(8, this.savedBaud, true);
    b[12] = SIM_BAUDS.length;
    SIM_BAUDS.forEach((rate, i) => view.setUint32(AUX_PORT_HEAD + 4 * i, rate, true));
    return b;
  }
}

export const createAuxPortSim = (): SimHandler[] => [new FakeAuxPort()];
