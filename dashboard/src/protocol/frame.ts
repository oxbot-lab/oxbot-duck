// 桥接协议的帧：'O' 'X'（2026-11-22 以前是 'X' 'G'）、版本 1、opcode、seq（u16）、数据长度（u16）、数据、CRC-16/CCITT-FALSE（u16），全部小端。
// 回复的 opcode 是请求的 | 0x80，seq 和请求相同，数据第 1 个字节是状态码。
//
// USB 上收到的是完整的字节流；蓝牙上板子的回复超过约 120 字节会被拆成几个通知（docs/protocol.md 蓝牙一节），
// 所以解码器只认字节流，不管一次来多少。

export const FRAME_VERSION = 1;
export const MAX_PAYLOAD = 512;
const HEADER = 8;
const OVERHEAD = HEADER + 2;
const MAGIC0 = 0x4f; // 'O'
const MAGIC1 = 0x58; // 'X'

export interface Frame {
  opcode: number;
  seq: number;
  payload: Uint8Array;
}

export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
    }
  }
  return crc;
}

export function encodeFrame(opcode: number, seq: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  if (payload.length > MAX_PAYLOAD) {
    throw new RangeError(`payload longer than ${MAX_PAYLOAD} bytes`);
  }
  const frame = new Uint8Array(OVERHEAD + payload.length);
  const view = new DataView(frame.buffer);
  frame.set([MAGIC0, MAGIC1, FRAME_VERSION, opcode & 0xff]);
  view.setUint16(4, seq & 0xffff, true);
  view.setUint16(6, payload.length, true);
  frame.set(payload, HEADER);
  view.setUint16(HEADER + payload.length, crc16(frame.subarray(0, HEADER + payload.length)), true);
  return frame;
}

/**
 * 从任意切分的字节流里找帧。
 *
 * 和 duck-onboard 网页的解码器不同，这里遇到坏帧不抛异常、不清空缓冲：
 * 只跳过这个 'O'，从下一个字节接着找。这样一段噪声里碰巧出现的 "OX" 不会吞掉后面真正的帧，
 * 一个坏帧也不会让同一批里的好帧丢掉。丢掉的字节和 CRC 错误各自计数，链路页显示。
 */
export class FrameDecoder {
  private buffer = new Uint8Array(0);
  discardedBytes = 0;
  crcErrors = 0;

  feed(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;

    const frames: Frame[] = [];
    let start = 0;
    for (;;) {
      const b = this.buffer;
      let magic = -1;
      for (let i = start; i + 1 < b.length; i++) {
        if (b[i] === MAGIC0 && b[i + 1] === MAGIC1) {
          magic = i;
          break;
        }
      }
      if (magic < 0) {
        // 最后一个 'O' 可能是下一块里帧头的前一半
        const keep = b.length > start && b[b.length - 1] === MAGIC0 ? 1 : 0;
        this.discardedBytes += b.length - start - keep;
        this.buffer = b.slice(b.length - keep);
        return frames;
      }
      this.discardedBytes += magic - start;
      start = magic;
      if (b.length - start < HEADER) {
        break;
      }
      const view = new DataView(b.buffer, b.byteOffset + start, b.length - start);
      const version = b[start + 2];
      const count = view.getUint16(6, true);
      if (version !== FRAME_VERSION || count > MAX_PAYLOAD) {
        this.discardedBytes += 1;
        start += 1;
        continue;
      }
      const total = OVERHEAD + count;
      if (b.length - start < total) {
        break;
      }
      const packet = b.subarray(start, start + total);
      if (crc16(packet.subarray(0, total - 2)) !== view.getUint16(total - 2, true)) {
        this.crcErrors += 1;
        this.discardedBytes += 1;
        start += 1;
        continue;
      }
      frames.push({ opcode: packet[3]!, seq: view.getUint16(4, true), payload: packet.slice(HEADER, total - 2) });
      start += total;
    }
    this.buffer = this.buffer.slice(start);
    return frames;
  }
}
