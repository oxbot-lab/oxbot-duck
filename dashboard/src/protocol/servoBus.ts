// EXCHANGE 装的飞特舵机包，和 ARM 的请求。格式和允许写哪些地址
// 见 duck-onboard docs/protocol.md。
//
// 配置器只编得出这几种：PING、读，以及只发给一颗的写 ID（5）、位置偏移（31）、锁（55）、关扭矩（40 写 0）。
// 开扭矩、目标位置、增益这些会让舵机用力的写编不出来；isForbiddenExchange 给模拟板子数配置器不该发的请求。

import { ProtocolError } from './errors';

export const SERVO_BROADCAST = 254;
export const Inst = { PING: 1, READ: 2, WRITE: 3, SYNC_READ: 0x82, SYNC_WRITE: 0x83 } as const;
export const Reg = { ID: 5, OFFSET: 31, TORQUE: 40, LOCK: 55, POSITION: 56 } as const;

/** EXCHANGE 的超时，固件只收 1–50 ms（含发送和接收） */
export const EXCHANGE_TIMEOUT_MAX_MS = 50;

export const armRequest = (): Uint8Array => Uint8Array.of(0x41, 0x52, 0x4d, 0x21);

export interface ServoPacket {
  id: number;
  /** 请求里是指令；舵机的状态包里是错误字节 */
  instruction: number;
  params: Uint8Array;
}

const isByte = (v: number) => Number.isInteger(v) && v >= 0 && v <= 255;

function checkId(id: number): number {
  if (!Number.isInteger(id) || id < 0 || id >= SERVO_BROADCAST) {
    throw new ProtocolError(`servo id ${id} must be 0–253`);
  }
  return id;
}

export function encodeServoPacket(id: number, instruction: number, params: ArrayLike<number> = []): Uint8Array {
  const out = new Uint8Array(6 + params.length);
  out.set([0xff, 0xff, id, params.length + 2, instruction]);
  out.set(Array.from(params), 5);
  let sum = 0;
  for (let i = 2; i < out.length - 1; i++) {
    sum += out[i]!;
  }
  out[out.length - 1] = ~sum & 0xff;
  return out;
}

/** 一个完整的飞特包，从 offset 开始；不是就返回 null */
function packetAt(bytes: Uint8Array, offset: number): ServoPacket | null {
  const len = bytes[offset + 3];
  if (bytes.length - offset < 6 || bytes[offset] !== 0xff || bytes[offset + 1] !== 0xff || bytes[offset + 2] === 0xff || len === undefined || len < 2) {
    return null;
  }
  const end = offset + len + 4;
  if (end > bytes.length) {
    return null;
  }
  let sum = 0;
  for (let i = offset + 2; i < end; i++) {
    sum += bytes[i]!;
  }
  if ((sum & 0xff) !== 0xff) {
    return null;
  }
  return { id: bytes[offset + 2]!, instruction: bytes[offset + 4]!, params: bytes.slice(offset + 5, end - 1) };
}

export function parseServoPacket(bytes: Uint8Array): ServoPacket | null {
  const packet = packetAt(bytes, 0);
  return packet && packet.params.length + 6 === bytes.length ? packet : null;
}

/** EXCHANGE 回复里的状态包，按到达顺序 */
export function parseServoReplies(bytes: Uint8Array): ServoPacket[] {
  const out: ServoPacket[] = [];
  for (let o = 0; o < bytes.length; ) {
    const packet = packetAt(bytes, o);
    if (!packet) {
      throw new ProtocolError('bad servo status packet');
    }
    out.push(packet);
    o += packet.params.length + 6;
  }
  return out;
}

/** 配置器允许的写：只发给一颗，都不让舵机用力 */
export function configuratorMayWrite(id: number, address: number, value: ArrayLike<number>): boolean {
  const v = Array.from(value);
  if (!Number.isInteger(id) || id < 0 || id >= SERVO_BROADCAST || !v.every(isByte)) {
    return false;
  }
  switch (address) {
    case Reg.ID:
      return v.length === 1 && v[0]! >= 1 && v[0]! <= 253;
    case Reg.OFFSET:
      return v.length === 2 && (v[0]! | (v[1]! << 8)) <= 4095;
    case Reg.LOCK:
      return v.length === 1 && v[0]! <= 1;
    case Reg.TORQUE:
      return v.length === 1 && v[0] === 0;
    default:
      return false;
  }
}

export const servoRequest = {
  ping: (id: number): Uint8Array => encodeServoPacket(checkId(id), Inst.PING),
  read(id: number, address: number, length: number): Uint8Array {
    if (!isByte(address) || !Number.isInteger(length) || length < 1 || length > 253 || address + length > 256) {
      throw new ProtocolError(`bad servo read ${address}+${length}`);
    }
    return encodeServoPacket(checkId(id), Inst.READ, [address, length]);
  },
  write(id: number, address: number, value: ArrayLike<number>): Uint8Array {
    if (!configuratorMayWrite(id, address, value)) {
      throw new ProtocolError(`the configurator may not write ${Array.from(value).join(',')} to register ${address} of servo ${id}`);
    }
    return encodeServoPacket(id, Inst.WRITE, [address, ...Array.from(value)]);
  },
};

export function exchangeRequest(packet: Uint8Array, { expectReply, timeoutMs }: { expectReply: boolean; timeoutMs: number }): Uint8Array {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > EXCHANGE_TIMEOUT_MAX_MS) {
    throw new ProtocolError(`EXCHANGE timeout ${timeoutMs} ms must be 1–${EXCHANGE_TIMEOUT_MAX_MS}`);
  }
  const out = new Uint8Array(3 + packet.length);
  out.set([expectReply ? 1 : 0, timeoutMs & 0xff, timeoutMs >> 8]);
  out.set(packet, 3);
  return out;
}

/** 这个 EXCHANGE 请求是不是配置器编不出来的写（会让舵机用力或转，或者发给全部舵机） */
export function isForbiddenExchange(payload: Uint8Array): boolean {
  const packet = parseServoPacket(payload.slice(3));
  if (!packet) {
    return false;
  }
  if (packet.instruction === Inst.SYNC_WRITE) {
    return true;
  }
  return packet.instruction === Inst.WRITE && !configuratorMayWrite(packet.id, packet.params[0] ?? -1, packet.params.slice(1));
}
