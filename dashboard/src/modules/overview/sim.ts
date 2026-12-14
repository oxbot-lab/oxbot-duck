// 模拟板子的读舵机（SERVO_INFO）：松力时回 15 个舵机的读数（位置跟着模拟机器鸭的姿势），上着力回 NOT_NOW / WALKING。
// encodeServoInfo 和 protocol.ts 的 decodeServoInfo 互为反函数，test/modules/overview.test.ts 来回转换核对。

import { Op, Reply, Why } from '../../protocol/commands';
import { JOINTS } from '../../protocol/joints';
import { Writer } from '../../sim/encode';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';

export interface SimServo {
  id: number;
  result: number;
  position: number;
  speed: number;
  loadPermille: number;
  voltageDv: number;
  temperatureC: number;
  status: number;
  currentRaw: number;
}

const signMagnitude = (v: number) => (v < 0 ? 0x8000 | (-v & 0x7fff) : v & 0x7fff);

export function encodeServoInfo(servos: SimServo[]): Uint8Array {
  const w = new Writer(2 + 17 * servos.length);
  w.u8(0, 1);
  w.u8(1, servos.length);
  servos.forEach((s, k) => {
    const o = 2 + 17 * k;
    w.u8(o, s.id);
    w.u8(o + 1, s.result);
    if (s.result !== 0) {
      return;
    }
    const reg = (address: number) => o + 2 + address - 56;
    w.u16(reg(56), signMagnitude(s.position));
    w.u16(reg(58), signMagnitude(s.speed));
    w.u16(reg(60), (s.loadPermille < 0 ? 0x400 : 0) | Math.min(1000, Math.abs(s.loadPermille)));
    w.u8(reg(62), s.voltageDv);
    w.u8(reg(63), s.temperatureC);
    w.u8(reg(65), s.status);
    w.u16(reg(69), s.currentRaw);
  });
  return w.bytes;
}

export class FakeServoInfo implements SimHandler {
  readonly opcode = Op.SERVO_INFO;

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    if (payload.length) {
      return refuse(Why.MALFORMED);
    }
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    const t = ctx.now / 1000;
    const positions = ctx.positions();
    return [
      Reply.OK,
      encodeServoInfo(
        JOINTS.map((joint, j) => ({
          id: joint.id,
          result: 0,
          position: positions[j]!,
          speed: 0,
          loadPermille: 0,
          voltageDv: 83 + (j % 2),
          temperatureC: 33 + (j % 5),
          status: 0,
          currentRaw: 2 + Math.round(3 * Math.abs(Math.sin(t + j))),
        })),
      ),
    ];
  }
}

export const createServosSim = (): SimHandler[] => [new FakeServoInfo()];
