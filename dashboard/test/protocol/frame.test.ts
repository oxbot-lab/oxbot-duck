import { describe, expect, test } from 'vitest';
import { concat, fromHex } from '../../src/protocol/bytes';
import { crc16, encodeFrame, FrameDecoder } from '../../src/protocol/frame';
import { fixture } from '../helpers';

interface FrameVector { opcode: number; seq: number; payload: string; frame: string }
const vectors = fixture<{ frames: FrameVector[] }>('duck-onboard-vectors.json').frames;
const frames = vectors.map((f) => fromHex(f.frame));

describe('帧', () => {
  test('CRC-16/CCITT-FALSE 的校验值', () => {
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });

  test('编出来的帧和 servo_bridge.encode_frame 逐字节相同', () => {
    for (const f of vectors) {
      expect(encodeFrame(f.opcode, f.seq, fromHex(f.payload))).toEqual(fromHex(f.frame));
    }
  });

  test('噪声里、任意切分的字节流里都能找到帧', () => {
    const stream = concat(Uint8Array.of(1, 2, 0x4f), frames[0]!, Uint8Array.of(0x4f), ...frames.slice(1));
    for (const size of [1, 7, 120, stream.length]) {
      const d = new FrameDecoder();
      const got = [];
      for (let o = 0; o < stream.length; o += size) {
        got.push(...d.feed(stream.subarray(o, o + size)));
      }
      expect(got.map((f) => [f.opcode, f.seq])).toEqual(vectors.map((f) => [f.opcode, f.seq]));
      got.forEach((f, i) => expect(f.payload).toEqual(fromHex(vectors[i]!.payload)));
    }
  });

  test('坏帧只丢它自己，后面的好帧照常收到', () => {
    const bad = frames[1]!.slice();
    bad[9] = bad[9]! ^ 1;
    const d = new FrameDecoder();
    const got = d.feed(concat(bad, frames[2]!, frames[3]!));
    expect(got.map((f) => f.seq)).toEqual([vectors[2]!.seq, vectors[3]!.seq]);
    expect(d.crcErrors).toBe(1);
  });

  test('噪声里碰巧像帧头的 "OX"，声称的长度盖住了后面的真帧：真帧照样收到', () => {
    // 假帧头说数据有 20 字节，要等 30 字节；后面三个真帧共 36 字节。CRC 对不上后只跳过 1 个字节重新找
    const fake = Uint8Array.of(0x4f, 0x58, 1, 0x0b, 0, 0, 20, 0);
    const d = new FrameDecoder();
    const got = d.feed(concat(fake, frames[0]!, frames[3]!, frames[1]!));
    expect(got.map((f) => f.seq)).toEqual([vectors[0]!.seq, vectors[3]!.seq, vectors[1]!.seq]);
  });

  test('版本不对的帧头被跳过，不吞掉后面的帧', () => {
    const wrongVersion = frames[0]!.slice();
    wrongVersion[2] = 2;
    const d = new FrameDecoder();
    expect(d.feed(concat(wrongVersion, frames[4]!)).map((f) => f.seq)).toEqual([vectors[4]!.seq]);
  });

  test('旧帧头 "XG"（2026-11-22 以前的固件）的帧不认', () => {
    const old = frames[0]!.slice();
    old.set([0x58, 0x47], 0);
    expect(new FrameDecoder().feed(old)).toEqual([]);
  });

  test('蓝牙芯片的 MSP 轮询夹在帧之间时被丢掉', () => {
    const msp = fromHex('24583c00020000008a'); // $X< MSP_FC_VARIANT
    const d = new FrameDecoder();
    expect(d.feed(concat(msp, frames[0]!, msp, frames[3]!)).map((f) => f.seq)).toEqual([vectors[0]!.seq, vectors[3]!.seq]);
  });
});
