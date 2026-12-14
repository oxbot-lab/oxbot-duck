// 板上蓝牙芯片（ESP32-C2）自己的命令：经 ABF3 写请求、ABF4 通知回复（字节怎么搬在 transport/webBluetooth.ts 的 chip）。
// 经蓝牙更新固件只用到其中三条（105–107，见后面的 IspCmd）。纯函数，不碰浏览器。
//
//   message RequestPacket  { uint32 commandID = 1; bytes content = 2; }
//   message ResponsePacket { uint32 commandID = 1; uint32 resultCode = 2; bytes content = 3; }   resultCode 0 是成功
//
// - 请求：[长度 u16 小端][RequestPacket]，长度是后面 protobuf 的字节数。
// - 回复：[长度 u16 小端][protobuf 的长度 varint][ResponsePacket]，前面的长度把 varint 也算在内。
//   回复比请求多一个 varint：回复里的 protobuf 带自己的长度前缀。Chrome 拿到的是原样的通知，两层长度都要自己去掉。

import { crc32 } from '../../protocol/crc32';

export class ChipFormatError extends Error {
  constructor(what: string) {
    super(`bad bluetooth chip reply: ${what}`);
    this.name = 'ChipFormatError';
  }
}

// ---------- protobuf（只用到 varint 和 bytes 两种字段） ----------

function pushVarint(out: number[], value: number): void {
  let n = value >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
}

/** 读一个 varint，返回 [值, 下一个字节的位置] */
function readVarint(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0;
  for (let i = 0; i < 10; i++) {
    const b = bytes[offset + i];
    if (b === undefined) {
      throw new ChipFormatError('varint runs past the end');
    }
    value += (b & 0x7f) * 2 ** (7 * i);
    if (!(b & 0x80)) {
      return [value, offset + i + 1];
    }
  }
  throw new ChipFormatError('varint too long');
}

export type ProtoValue = number | Uint8Array;

/** 编一条消息：数是 varint，字节串是 bytes。和 proto3 一样，0 和空的字段不写 */
export function encodeMessage(fields: readonly (readonly [field: number, value: ProtoValue])[]): Uint8Array {
  const out: number[] = [];
  for (const [field, value] of fields) {
    if (typeof value === 'number') {
      if (value !== 0) {
        pushVarint(out, (field << 3) | 0);
        pushVarint(out, value);
      }
    } else if (value.length) {
      pushVarint(out, (field << 3) | 2);
      pushVarint(out, value.length);
      out.push(...value);
    }
  }
  return Uint8Array.from(out);
}

/** 解一条消息：字段号 → 值（同一个字段出现几次时用最后一个）。不认识的字段按类型跳过 */
export function decodeMessage(bytes: Uint8Array): Map<number, ProtoValue> {
  const fields = new Map<number, ProtoValue>();
  let o = 0;
  while (o < bytes.length) {
    const [key, next] = readVarint(bytes, o);
    o = next;
    const field = Math.floor(key / 8);
    switch (key % 8) {
      case 0: {
        const [value, after] = readVarint(bytes, o);
        fields.set(field, value);
        o = after;
        break;
      }
      case 1:
        o += 8;
        break;
      case 2: {
        const [length, start] = readVarint(bytes, o);
        if (start + length > bytes.length) {
          throw new ChipFormatError('field runs past the end');
        }
        fields.set(field, bytes.slice(start, start + length));
        o = start + length;
        break;
      }
      case 5:
        o += 4;
        break;
      default:
        throw new ChipFormatError(`wire type ${key % 8}`);
    }
    if (o > bytes.length) {
      throw new ChipFormatError('field runs past the end');
    }
  }
  return fields;
}

const numberField = (m: Map<number, ProtoValue>, field: number): number => {
  const v = m.get(field);
  return typeof v === 'number' ? v : 0;
};
const bytesField = (m: Map<number, ProtoValue>, field: number): Uint8Array => {
  const v = m.get(field);
  return v instanceof Uint8Array ? v : new Uint8Array();
};

/** 前面加 u16 小端的长度 */
export function withLength(body: Uint8Array): Uint8Array {
  if (body.length > 0xffff) {
    throw new RangeError('bluetooth chip packet too long');
  }
  const out = new Uint8Array(2 + body.length);
  out[0] = body.length & 0xff;
  out[1] = body.length >> 8;
  out.set(body, 2);
  return out;
}

/** 前面加 protobuf 的长度 varint（回复的格式） */
export function delimited(message: Uint8Array): Uint8Array {
  const head: number[] = [];
  pushVarint(head, message.length);
  const out = new Uint8Array(head.length + message.length);
  out.set(head);
  out.set(message, head.length);
  return out;
}

// ---------- 请求和回复 ----------

/** 写给 ABF3 的一条请求 */
export function encodeChipRequest(commandID: number, content: Uint8Array = new Uint8Array()): Uint8Array {
  return withLength(
    encodeMessage([
      [1, commandID],
      [2, content],
    ]),
  );
}

export interface ChipReply {
  commandID: number;
  /** 0 是成功 */
  resultCode: number;
  content: Uint8Array;
}

/** 一条回复去掉 u16 长度以后的部分：[varint 长度][ResponsePacket]，varint 说的长度必须正好是剩下的 */
export function decodeChipReplyBody(body: Uint8Array): ChipReply {
  const [length, start] = readVarint(body, 0);
  if (start + length !== body.length) {
    throw new ChipFormatError(`length ${length} but ${body.length - start} bytes`);
  }
  const m = decodeMessage(body.subarray(start));
  return { commandID: numberField(m, 1), resultCode: numberField(m, 2), content: bytesField(m, 3) };
}

/**
 * 最长的回复：nanopb 里 content 最多 512 字节，加上字段头和两层长度不到 540。
 * 长度比这个大就是没对齐（比如中途开始收），整个丢掉重新来。
 */
const MAX_REPLY_BODY = 1024;

/** 把 ABF4 的通知拼成一条条回复：一条回复可能分几次通知到，一次通知里也可能有一条半 */
export class ChipReplyDecoder {
  private buffer = new Uint8Array(0);
  /** 丢掉的坏回复（长度不对、protobuf 解不开）的条数 */
  bad = 0;

  feed(chunk: Uint8Array): ChipReply[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    const replies: ChipReply[] = [];
    while (this.buffer.length >= 2) {
      const size = this.buffer[0]! | (this.buffer[1]! << 8);
      if (size === 0 || size > MAX_REPLY_BODY) {
        this.bad += 1;
        this.buffer = new Uint8Array(0);
        break;
      }
      if (this.buffer.length < 2 + size) {
        break;
      }
      const body = this.buffer.subarray(2, 2 + size);
      this.buffer = this.buffer.slice(2 + size);
      try {
        replies.push(decodeChipReplyBody(body));
      } catch {
        this.bad += 1;
      }
    }
    return replies;
  }

  /** 丢掉还没拼完的半条（发新请求之前：之前的半条不会再有下文） */
  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}

// ---------- 可靠包 ----------

export { crc32 };

/**
 * 可靠包：[CRC-32 小端][dataId][数据]，CRC 算的是 dataId 加数据。
 * dataId 只有一个字节：开始包是 0，之后第 n 块是 n，满 256 回到 0。
 */
export function reliablePacket(dataId: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + data.length);
  out[4] = dataId & 0xff;
  out.set(data, 5);
  new DataView(out.buffer).setUint32(0, crc32(out.subarray(4)), true);
  return out;
}

// ---------- 经蓝牙芯片刷飞控（机器鸭）的固件 ----------
//
// 网页不自己说串口引导程序的协议：把 .bin 一块块交给蓝牙芯片，芯片自己让飞控进 ISP、擦除、写入、校验。
// Oxbot Duck 蓝牙固件 0.1.1 起有这三条命令；2026-11-25 在真板上刷成过一次，结果码和开始包的细节还没逐项核对。

export const IspCmd = {
  /** 让飞控进 ISP 模式并擦除：可靠包，dataId 0，内容见 ispStartContent */
  START: 105,
  /** 写一块：可靠包，dataId 从 1 起，一个字节回绕，每块 ISP_BLOCK_BYTES */
  WRITE: 106,
  /** 结束并校验：内容是空的 */
  END: 107,
} as const;

export const ISP_BLOCK_BYTES = 500;

/** 结果码 */
export const IspResult = {
  OK: 0,
  /** 收到的包 CRC 或 dataId 不对 */
  BAD_PACKET: 63,
  /** 进度：内容第 0 个字节是百分比，不是最后的回复 */
  PROGRESS: 64,
  /** 连不上飞控（进不了 ISP） */
  NO_FC: 65,
  /** 芯片 PID 不对或者读不到 */
  PID: 66,
  ERASE: 67,
  WRITE: 68,
  VERIFY: 69,
} as const;

/** 开始包里的芯片 PID 两个字节都是 FF：不检查 */
export const ISP_NO_PID = 0xffff;

/**
 * 开始包（命令 105）的内容：可靠包 dataId 0，后面 12 字节，小端：
 * 烧录地址 u32（片内 Flash 开头）、固件大小 u32、波特率 u16（单位 100 Hz）、PID 高、低。
 * 芯片用不用烧录地址和波特率还没核对。
 */
export function ispStartContent(romBase: number, romSize: number, baud = 115200, pid = ISP_NO_PID): Uint8Array {
  const body = new Uint8Array(12);
  const v = new DataView(body.buffer);
  v.setUint32(0, romBase >>> 0, true);
  v.setUint32(4, romSize >>> 0, true);
  v.setUint16(8, Math.round(baud / 100), true);
  body[10] = (pid >> 8) & 0xff;
  body[11] = pid & 0xff;
  return reliablePacket(0, body);
}
