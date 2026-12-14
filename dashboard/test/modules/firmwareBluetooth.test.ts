// 经蓝牙更新机器鸭的固件：网页把 .bin 交给板上蓝牙芯片（命令 105–107），芯片自己刷 ROM 引导程序里的板子。
// 芯片命令的 protobuf 和两层长度、ABF4 通知怎么拆都拼得回来、可靠包和 CRC-32、dataId 满 256 回绕、一次只有一条在等；
// 模拟的板子发了 BOOTLOADER 以后进 ROM、透传不再回答；模拟的芯片刷完让它从新固件启动。

import { crc32 as zlibCrc32 } from 'node:zlib';
import { afterEach, describe, expect, test } from 'vitest';
import type { FlashStep } from '../../src/modules/firmware/flow';
import { ChipClient, chipClientOf, FlashError, flashOverBluetooth } from '../../src/modules/firmware/flow';
import {
  ChipReplyDecoder,
  crc32,
  decodeChipReplyBody,
  decodeMessage,
  delimited,
  encodeChipRequest,
  encodeMessage,
  ISP_BLOCK_BYTES,
  IspCmd,
  IspResult,
  ispStartContent,
  reliablePacket,
  withLength,
} from '../../src/modules/firmware/protocol';
import { FakeBtChip, makeFirmwareImage } from '../../src/modules/firmware/sim';
import { fromHex, toHex } from '../../src/protocol/bytes';
import { Op, Reply, Why } from '../../src/protocol/commands';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { FLASH_BASE } from '../../src/transport/dfu';
import { flush } from '../helpers';

const sessions: DuckSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

async function connect(options: { chip?: FakeBtChip; walking?: boolean } = {}) {
  const chip = options.chip ?? new FakeBtChip();
  const duck = new FakeDuck({ port: 'ble', latency: 'instant', walking: options.walking, chip });
  const statuses: unknown[] = [];
  const listener: SessionListener = { status: (s) => statuses.push(s), calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  const session = new DuckSession(duck, listener);
  sessions.push(session);
  await session.start();
  await flush();
  return { duck, chip, session, statuses };
}

const FAST = { romStartMs: 0, longMs: 200, blockMs: 100 };

async function flash(session: DuckSession, image: Uint8Array, statuses: unknown[], onStep: (s: FlashStep) => void = () => {}) {
  const steps: FlashStep[] = [];
  const progress: [string, number, number][] = [];
  const client = chipClientOf(session.chip)!;
  const result = await flashOverBluetooth(
    image,
    {
      link: session,
      chip: client,
      timing: FAST,
      sleep: () => flush(),
      waitForFirmware: async () => {
        const n = statuses.length;
        for (let i = 0; i < 50 && statuses.length === n; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        return statuses.length > n ? (statuses.at(-1) as never) : null;
      },
    },
    { step: (s) => (steps.push(s), onStep(s)), progress: (phase, done, total) => progress.push([phase, done, total]) },
  );
  return { result, steps, progress };
}

const ascii = (text: string) => new TextEncoder().encode(text);

/** 芯片回的一条：[u16 长度][varint 长度][ResponsePacket] */
const chipReply = (commandID: number, resultCode = 0, content: Uint8Array = new Uint8Array()) =>
  withLength(
    delimited(
      encodeMessage([
        [1, commandID],
        [2, resultCode],
        [3, content],
      ]),
    ),
  );

describe('请求和回复的格式', () => {
  test('请求：u16 小端长度 + RequestPacket；0 和空的字段不写', () => {
    expect(toHex(encodeChipRequest(IspCmd.END))).toBe('0200086b');
    // 一块：505 字节的内容，长度是两字节的 varint
    const block = encodeChipRequest(IspCmd.WRITE, new Uint8Array(505));
    expect(block.length).toBe(2 + 2 + 3 + 505);
    expect(toHex(block.subarray(0, 7))).toBe('fe01086a12f903'); // 长度 510 = 2 + 1 + 2 + 505
  });

  test('protobuf 来回：大的 varint、不认识的字段跳过', () => {
    const bytes = encodeMessage([
      [1, 1000001],
      [2, 0xffffffff],
      [3, ascii('hi')],
    ]);
    const m = decodeMessage(bytes);
    expect([m.get(1), m.get(2), m.get(3)]).toEqual([1000001, 0xffffffff, ascii('hi')]);
    // 字段 4 fixed32、字段 5 fixed64、字段 6 varint：跳过，后面的字段照样读到
    const extra = Uint8Array.of(0x25, 1, 2, 3, 4, 0x29, 1, 2, 3, 4, 5, 6, 7, 8, 0x30, 0x96, 0x01, 0x08, 0x07);
    expect(decodeMessage(extra).get(1)).toBe(7);
    expect(() => decodeMessage(Uint8Array.of(0x1a, 0x05, 1))).toThrow();
  });

  test('回复：06 00 05 08 6A 1A 01 02（两层长度，resultCode 0 不写）', () => {
    const [reply, ...rest] = new ChipReplyDecoder().feed(fromHex('0600'.concat('05086a1a0102')));
    expect(rest).toEqual([]);
    expect(reply).toEqual({ commandID: IspCmd.WRITE, resultCode: 0, content: Uint8Array.of(2) });
    expect(toHex(chipReply(IspCmd.WRITE, 0, Uint8Array.of(2)))).toBe('060005086a1a0102');
  });

  test('回复里的 varint 长度必须正好是剩下的字节数', () => {
    expect(decodeChipReplyBody(fromHex('05086a1a0141'))).toEqual({ commandID: IspCmd.WRITE, resultCode: 0, content: ascii('A') });
    expect(() => decodeChipReplyBody(fromHex('04086a1a0141'))).toThrow();
    expect(() => decodeChipReplyBody(fromHex('06086a1a0141'))).toThrow();
    // 没有 varint、直接是 protobuf：对不上，算坏的
    expect(() => decodeChipReplyBody(fromHex('086a1a0141'))).toThrow();
  });
});

describe('ABF4 的通知怎么拆都拼得回来', () => {
  // 三条回复连在一起：开始的进度、开始成功、写一块成功
  const all = Uint8Array.from([
    ...chipReply(IspCmd.START, IspResult.PROGRESS, Uint8Array.of(40)),
    ...chipReply(IspCmd.START),
    ...chipReply(IspCmd.WRITE, 0, Uint8Array.of(2)),
  ]);
  const expected = new ChipReplyDecoder().feed(all);

  test('一次给完：三条', () => {
    expect(expected.map((r) => [r.commandID, r.resultCode])).toEqual([
      [IspCmd.START, IspResult.PROGRESS],
      [IspCmd.START, 0],
      [IspCmd.WRITE, 0],
    ]);
  });

  test('任意一处切开、每字节一段、随机切成几段，结果都一样', () => {
    for (let cut = 1; cut < all.length; cut++) {
      const d = new ChipReplyDecoder();
      expect([...d.feed(all.subarray(0, cut)), ...d.feed(all.subarray(cut))], `cut ${cut}`).toEqual(expected);
    }
    const d = new ChipReplyDecoder();
    expect([...all].flatMap((b) => d.feed(Uint8Array.of(b)))).toEqual(expected);
    let seed = 7;
    for (let round = 0; round < 50; round++) {
      const parts: ReturnType<ChipReplyDecoder['feed']> = [];
      const d2 = new ChipReplyDecoder();
      for (let o = 0; o < all.length; ) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const n = 1 + (seed % 10);
        parts.push(...d2.feed(all.subarray(o, o + n)));
        o += n;
      }
      expect(parts).toEqual(expected);
    }
  });

  test('坏的一条丢掉，后面的照样拼；长度大得离谱就整个丢掉', () => {
    const d = new ChipReplyDecoder();
    const bad = fromHex('0300ff0102');
    expect(d.feed(Uint8Array.from([...bad, ...all]))).toEqual(expected);
    expect(d.bad).toBe(1);
    expect(d.feed(fromHex('ffff0102'))).toEqual([]);
    expect(d.bad).toBe(2);
    expect(d.feed(all)).toEqual(expected);
  });
});

describe('可靠包和 CRC-32', () => {
  test('CRC-32 和 zlib 的一样', () => {
    expect(crc32(ascii('123456789'))).toBe(0xcbf43926);
    const data = makeFirmwareImage({ bytes: 4096 });
    expect(crc32(data)).toBe(zlibCrc32(data));
  });

  test('[CRC-32 小端][dataId][数据]，CRC 算 dataId 加数据', () => {
    const packet = reliablePacket(0, ascii('123456789'));
    expect(packet.length).toBe(5 + 9);
    expect(packet[4]).toBe(0);
    expect(toHex(packet.subarray(5))).toBe(toHex(ascii('123456789')));
    const crc = zlibCrc32(Uint8Array.of(0, ...ascii('123456789')));
    expect(new DataView(packet.buffer).getUint32(0, true)).toBe(crc);
  });

  test('dataId 只有一个字节：255 之后是 0、1', () => {
    expect([1, 255, 256, 257, 511, 512].map((n) => reliablePacket(n, Uint8Array.of(9))[4])).toEqual([1, 255, 0, 1, 255, 0]);
    const wrapped = reliablePacket(256, Uint8Array.of(9));
    expect(new DataView(wrapped.buffer).getUint32(0, true)).toBe(zlibCrc32(Uint8Array.of(0, 9)));
  });
});

describe('和芯片一问一答', () => {
  test('一次只有一条在等；别的命令号的回复不当成这一条的', async () => {
    const writes: Uint8Array[] = [];
    let events: { data(c: Uint8Array): void } | null = null;
    const client = new ChipClient({
      open: async (e) => void (events = e),
      write: async (bytes) => void writes.push(bytes),
    });
    const a = client.request(IspCmd.END);
    const b = client.request(IspCmd.WRITE);
    await flush();
    expect(writes.map(toHex)).toEqual(['0200086b']);
    events!.data(chipReply(IspCmd.WRITE, 1)); // 不是 107 的：丢掉
    await flush();
    expect(writes.length).toBe(1);
    events!.data(chipReply(IspCmd.END));
    await expect(a).resolves.toMatchObject({ commandID: IspCmd.END, resultCode: 0 });
    await flush();
    expect(writes.map(toHex)).toEqual(['0200086b', '0200086a']);
    events!.data(chipReply(IspCmd.WRITE, 1));
    await expect(b).resolves.toMatchObject({ commandID: IspCmd.WRITE, resultCode: 1 });
  });

  test('进度回复（64）不算最后的回复：交给 onProgress、接着等', async () => {
    const written: Uint8Array[] = [];
    let feed: (bytes: Uint8Array) => void = () => {};
    const client = chipClientOf({
      open: async (events) => {
        feed = (b) => events.data(b);
      },
      write: async (b) => {
        written.push(b);
      },
    })!;
    const reply = (code: number, content: Uint8Array) =>
      withLength(delimited(encodeMessage([[1, IspCmd.END], [2, code], [3, content]])));
    const seen: number[] = [];
    const done = client.request(IspCmd.END, new Uint8Array(), 1000, { progressCode: IspResult.PROGRESS, onProgress: (r) => {
      seen.push(r.content[0]!);
    } });
    await flush();
    feed(reply(IspResult.PROGRESS, Uint8Array.of(40)));
    feed(reply(IspResult.PROGRESS, Uint8Array.of(90)));
    feed(reply(IspResult.OK, new Uint8Array()));
    expect((await done).resultCode).toBe(0);
    expect(seen).toEqual([40, 90]);
  });
});

describe('刷飞控的命令', () => {
  test('开始包：可靠包 dataId 0，烧录地址、大小、波特率（100 Hz 一个单位）、PID 都是 FF', () => {
    const c = ispStartContent(FLASH_BASE, 286020);
    expect(c.length).toBe(5 + 12);
    expect(c[4]).toBe(0);
    const v = new DataView(c.buffer);
    expect(v.getUint32(0, true)).toBe(crc32(c.subarray(4)));
    expect([v.getUint32(5, true), v.getUint32(9, true), v.getUint16(13, true), c[15], c[16]]).toEqual([0x08000000, 286020, 1152, 0xff, 0xff]);
  });
});

describe('经蓝牙更新', () => {
  test('BOOTLOADER、擦除、每 500 字节一块、校验，然后新固件回答 STATUS；期间不读 STATUS', async () => {
    const { duck, chip, session, statuses } = await connect();
    const image = makeFirmwareImage({ bytes: 3 * ISP_BLOCK_BYTES + 123 });
    const reads = () => duck.received.get(Op.STATUS) ?? 0;
    const at: Partial<Record<FlashStep, number>> = {};
    const { result, steps, progress } = await flash(session, image, statuses, (s) => (at[s] = reads()));
    expect(steps).toEqual(['restart', 'erase', 'write', 'verify', 'start']);
    expect(duck.flashed).toEqual(image);
    expect(chip.received.get(IspCmd.WRITE)).toBe(4);
    expect(progress.filter(([p]) => p === 'write').at(-1)).toEqual(['write', image.length, image.length]);
    expect(progress.filter(([p]) => p === 'erase').map(([, done]) => done)).toEqual([0, 40, 90]);
    expect(progress.filter(([p]) => p === 'verify').map(([, done]) => done)).toEqual([0, 50, 100]);
    expect(result.status).not.toBeNull();
    // 刷写期间会话没读 STATUS（ROM 不认这些帧），之后接着读
    expect(at.verify).toBe(at.restart);
    expect(reads()).toBeGreaterThan(at.start!);
    expect(duck.received.get(Op.BOOTLOADER)).toBe(1);
  });

  test('上着力：板子拒绝重启（NOT_NOW / WALKING），报 refused 和原因，芯片一条命令都没收到', async () => {
    const { chip, session, statuses } = await connect({ walking: true });
    await expect(flash(session, makeFirmwareImage({ bytes: 2000 }), statuses)).rejects.toMatchObject({ code: 'refused', why: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(chip.received.get(IspCmd.START)).toBeUndefined();
  });

  test('蓝牙固件不认这几条命令、没回答、写到一半出错：没开始是 bleStart，开始了是 bleWrite，带芯片的结果码', async () => {
    const old = await connect({ chip: new FakeBtChip({ silent: [IspCmd.START] }) });
    await expect(flash(old.session, makeFirmwareImage({ bytes: 2000 }), old.statuses)).rejects.toMatchObject({ code: 'bleStart', result: null });

    const broken = new FakeBtChip();
    broken.ispFailBlock = { block: 2, resultCode: IspResult.WRITE };
    const b = await connect({ chip: broken });
    const error = await flash(b.session, makeFirmwareImage({ bytes: 2000 }), b.statuses).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FlashError);
    expect(error).toMatchObject({ code: 'bleWrite', result: IspResult.WRITE });
  });
});
