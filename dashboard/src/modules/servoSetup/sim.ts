// 模拟板子的舵机总线：扮演 duck-onboard 的 EXCHANGE 和 ARM，总线上挂几颗模拟的 HD1910M。
// 规矩照 src/bridge.c：机器鸭没松力回 NOT_NOW / WALKING；写要先 ARM（关扭矩除外，否则 NOT_NOW / NOT_ARMED）；写权限 2 秒，写成功续上；
// 出错（舵机没回 SERVO_SILENT、回包不对 SERVO_REPLY）时收回写权限、全部舵机关扭矩。允许写的清单含地址 31，不在清单里的写回 BAD_REQUEST / SERVO_WRITE。
// 只模拟配置器会发的 PING、READ、WRITE；SYNC_READ、SYNC_WRITE 回 BAD_REQUEST / SERVO_PACKET。失败都是"类别 + 原因"。

import type { WhyCode } from '../../protocol/commands';
import { Op, Reply, Why } from '../../protocol/commands';
import { encodeServoPacket, Inst, parseServoPacket, Reg, SERVO_BROADCAST } from '../../protocol/servoBus';
import { JOINTS } from '../../protocol/joints';
import { BusUser } from '../../protocol/status';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import { COUNTS, IDENTITY } from './protocol';

const LEASE_MS = 2000;
const none: Uint8Array = new Uint8Array();

export interface SimServoInit {
  id: number;
  /** 舵机实际转到的原始位置（没有偏移时的读数） */
  raw: number;
  offset?: number;
  lock?: number;
}

export class FakeHd1910m {
  readonly memory = new Uint8Array(256);
  raw: number;

  constructor(init: SimServoInit) {
    this.raw = init.raw;
    this.memory.set([...IDENTITY, init.id, 0]);
    this.memory.set([5, 20], 21);
    this.memory.set([(init.offset ?? 0) & 0xff, (init.offset ?? 0) >> 8], Reg.OFFSET);
    this.memory[Reg.LOCK] = init.lock ?? 1;
    this.memory.set([80, 26], 62);
  }

  get id(): number {
    return this.memory[Reg.ID]!;
  }

  get offset(): number {
    return this.memory[Reg.OFFSET]! | (this.memory[Reg.OFFSET + 1]! << 8);
  }

  read(address: number, length: number): Uint8Array {
    const position = (((this.raw - this.offset) % COUNTS) + COUNTS) % COUNTS;
    this.memory.set([position & 0xff, position >> 8], Reg.POSITION);
    return this.memory.slice(address, address + length);
  }

  /** 锁着时 ID、增益、偏移这几格不改（servo_configurator 的演示舵机也是这样） */
  write(address: number, value: Uint8Array): void {
    if (this.memory[Reg.LOCK] !== 0 && (address === Reg.ID || address === 21 || address === Reg.OFFSET)) {
      return;
    }
    this.memory.set(value, address);
  }
}

/** src/bridge.c allowed_write，目标位置不查关节窗口 */
function firmwareAllows(address: number, value: Uint8Array, unicast: boolean): boolean {
  const u16 = value.length >= 2 ? value[0]! | (value[1]! << 8) : -1;
  switch (address) {
    case Reg.ID:
      return unicast && value.length === 1 && value[0]! >= 1 && value[0]! <= 253;
    case 21:
      return value.length === 2;
    case Reg.OFFSET:
      return unicast && value.length === 2 && u16 <= 4095;
    case Reg.TORQUE:
      return value.length === 1 && value[0]! <= 1;
    case 42:
      return unicast && value.length === 6 && u16 <= 4095 && value.slice(2).every((b) => b === 0);
    case 50:
    case 51:
      return value.length === 1;
    case Reg.LOCK:
      return value.length === 1 && value[0]! <= 1;
    default:
      return false;
  }
}

export interface FakeServoBusOptions {
  servos?: SimServoInit[];
}

export type DemoBusKind = 'one' | 'duck';

export const demoServos = (kind: DemoBusKind): SimServoInit[] =>
  kind === 'one' ? [{ id: 1, raw: 3317 }] : JOINTS.map((j, i) => ({ id: j.id, raw: 1800 + 37 * i }));

export class FakeServoBus {
  servos: FakeHd1910m[];
  armed = false;
  /** ARM 的次数（测试看流程开了几次写权限） */
  arms = 0;
  private leaseAt = 0;

  constructor(options: FakeServoBusOptions = {}) {
    this.servos = (options.servos ?? demoServos('one')).map((s) => new FakeHd1910m(s));
  }

  replace(servos: SimServoInit[]): void {
    this.servos = servos.map((s) => new FakeHd1910m(s));
    this.disarm();
  }

  disarm(): void {
    this.armed = false;
    for (const s of this.servos) {
      s.memory[Reg.TORQUE] = 0;
    }
  }

  handlers(): SimHandler[] {
    return [
      {
        opcode: Op.EXCHANGE,
        handle: (payload, ctx) => this.exchange(payload, ctx),
        disarmed: () => this.disarm(),
        // 拿着租约时 STATUS 说"这个连接直接控制着舵机"；模拟板子只有一个连接
        status: () => (this.armed ? { bus_user: BusUser.THIS_LEASE } : {}),
      },
      { opcode: Op.ARM, handle: (payload, ctx) => this.arm(payload, ctx) },
    ];
  }

  private expire(now: number): void {
    if (this.armed && now - this.leaseAt >= LEASE_MS) {
      this.disarm();
    }
  }

  private arm(payload: Uint8Array, ctx: SimContext): SimReply {
    this.expire(ctx.now);
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    if (payload.length !== 4) {
      return refuse(Why.MALFORMED);
    }
    if (new TextDecoder().decode(payload) !== 'ARM!') {
      return refuse(Why.VALUE);
    }
    this.armed = true;
    this.arms += 1;
    this.leaseAt = ctx.now;
    return [Reply.OK, none];
  }

  /** 碰过舵机总线以后的失败：收回写权限、给全部舵机松力（固件的规矩） */
  private fail(why: WhyCode): SimReply {
    if (this.armed) {
      this.disarm();
    }
    return refuse(why);
  }

  private exchange(payload: Uint8Array, ctx: SimContext): SimReply {
    this.expire(ctx.now);
    if (!ctx.limp) {
      return refuse(Why.WALKING);
    }
    if (payload.length < 9) {
      return refuse(Why.MALFORMED);
    }
    const timeout = payload[1]! | (payload[2]! << 8);
    if ((payload[0]! & 0xfe) !== 0 || timeout < 1 || timeout > 50) {
      return refuse(Why.VALUE);
    }
    const expectReply = (payload[0]! & 1) === 1;
    const packet = parseServoPacket(payload.slice(3));
    if (!packet) {
      return refuse(Why.MALFORMED);
    }
    const { id, instruction, params } = packet;
    const broadcast = id === SERVO_BROADCAST;
    let mutating = false;
    let safeOff = false;
    if (instruction === Inst.PING) {
      if (broadcast || params.length) {
        return refuse(Why.MALFORMED);
      }
    } else if (instruction === Inst.READ) {
      if (broadcast || params.length !== 2 || params[1] === 0 || params[1]! > 253 || params[0]! + params[1]! > 256) {
        return refuse(Why.MALFORMED);
      }
    } else if (instruction === Inst.WRITE) {
      if (params.length < 2) {
        return refuse(Why.MALFORMED);
      }
      if (!firmwareAllows(params[0]!, params.slice(1), !broadcast)) {
        return refuse(Why.VALUE);
      }
      mutating = true;
      safeOff = params[0] === Reg.TORQUE && params[1] === 0;
    } else {
      return refuse(Why.MALFORMED);
    }
    if (broadcast && expectReply) {
      return refuse(Why.VALUE);
    }
    if (mutating && !safeOff && !this.armed) {
      return refuse(Why.NOT_ARMED);
    }

    const targets = this.servos.filter((s) => broadcast || s.id === id);
    let reply: Uint8Array = none;
    if (instruction === Inst.WRITE) {
      for (const s of targets) {
        s.write(params[0]!, params.slice(1));
      }
    }
    if (expectReply) {
      if (targets.length === 0) {
        return this.fail(Why.SERVO_SILENT);
      }
      if (targets.length > 1) {
        return this.fail(Why.SERVO_REPLY);
      }
      const s = targets[0]!;
      // 改 ID 的写要是等了回复，舵机用新 ID 回答，固件只认旧 ID，判成坏包
      if (s.id !== id) {
        return this.fail(Why.SERVO_REPLY);
      }
      reply = encodeServoPacket(s.id, 0, instruction === Inst.READ ? s.read(params[0]!, params[1]!) : []);
    }
    if (mutating && this.armed) {
      this.leaseAt = ctx.now;
    }
    return [Reply.OK, reply];
  }
}

/** 演示里整页共用的那条总线，页面上的演示按钮用它换总线上挂的舵机 */
let demoBus: FakeServoBus | null = null;

export const currentDemoBus = (): FakeServoBus | null => demoBus;

export function createServoSetupSim(): SimHandler[] {
  demoBus = new FakeServoBus({ servos: demoServos('one') });
  return demoBus.handlers();
}
