import { describe, expect, test, vi } from 'vitest';
import { BridgeClient } from '../../src/link/bridgeClient';
import { Op, Reply, replyName, replyOf, Why, whyName } from '../../src/protocol/commands';
import { ClosedError, ReplyError, TimeoutError } from '../../src/protocol/errors';
import { encodeFrame, FrameDecoder } from '../../src/protocol/frame';
import { flush } from '../helpers';

/** 一块手动回复的板子：记下收到的请求，测试决定什么时候、回什么 */
function rig(timeoutMs = 100) {
  const decoder = new FrameDecoder();
  const sent: { opcode: number; seq: number; payload: Uint8Array }[] = [];
  const client = new BridgeClient(async (bytes) => void sent.push(...decoder.feed(bytes)), timeoutMs);
  const reply = (i: number, status: number = Reply.OK, data: number[] = [], opcode?: number) => {
    const req = sent[i]!;
    client.feed(encodeFrame((opcode ?? req.opcode) | 0x80, req.seq, Uint8Array.of(status, ...data)));
  };
  return { client, sent, reply };
}

describe('BridgeClient', () => {
  test('一次只发一条：上一条回来以后才发下一条', async () => {
    const { client, sent, reply } = rig();
    const a = client.request(Op.STATUS);
    const b = client.request(Op.RC);
    await flush();
    expect(sent.map((r) => r.opcode)).toEqual([Op.STATUS]);
    reply(0, Reply.OK, [1, 2]);
    await expect(a).resolves.toEqual(Uint8Array.of(1, 2));
    await flush();
    expect(sent.map((r) => r.opcode)).toEqual([Op.STATUS, Op.RC]);
    reply(1);
    await expect(b).resolves.toEqual(new Uint8Array());
  });

  test('松力插到队首', async () => {
    const { client, sent, reply } = rig();
    void client.request(Op.STATUS);
    void client.request(Op.RC);
    void client.request(Op.SERVO_INFO);
    const stop = client.request(Op.DISARM, new Uint8Array(), { urgent: true });
    await flush();
    reply(0);
    await flush();
    expect(sent[1]!.opcode).toBe(Op.DISARM);
    reply(1);
    await expect(stop).resolves.toBeDefined();
  });

  test('超时请求迟到的回复不会被当成下一条的回复', async () => {
    vi.useFakeTimers();
    try {
      const { client, reply } = rig(100);
      const a = client.request(Op.STATUS);
      const late = expect(a).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(101);
      await late;
      const b = client.request(Op.RC);
      await vi.advanceTimersByTimeAsync(0);
      reply(0, Reply.OK, [9]); // 第一条迟到的回复：seq 不对，丢掉
      reply(1, Reply.OK, [7]);
      await expect(b).resolves.toEqual(Uint8Array.of(7));
      expect(client.stats.timeouts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('失败的回复是两个字节：抛 ReplyError，带上哪一类和原因', async () => {
    const { client, reply } = rig();
    const a = client.request(Op.SERVO_INFO);
    await flush();
    reply(0, Reply.NOT_NOW, [Why.WALKING]);
    await expect(a).rejects.toMatchObject({ name: 'ReplyError', status: Reply.NOT_NOW, why: Why.WALKING, message: 'NOT_NOW / WALKING' });
    await expect(a).rejects.toBeInstanceOf(ReplyError);
    await expect(a).rejects.toMatchObject({ data: new Uint8Array() });
  });

  test('EXCHANGE 失败：原因后面接着已经收到的舵机字节，放在 data 里', async () => {
    const { client, reply } = rig();
    const a = client.request(Op.EXCHANGE);
    await flush();
    reply(0, Reply.FAILED, [Why.SERVO_REPLY, 0xff, 0xff, 0x0a]);
    await expect(a).rejects.toMatchObject({ status: Reply.FAILED, why: Why.SERVO_REPLY, data: Uint8Array.of(0xff, 0xff, 0x0a) });
  });

  test('失败的回复没有原因那个字节：按协议错误处理（板上是旧固件）', async () => {
    const { client, reply } = rig();
    const a = client.request(Op.STATUS);
    await flush();
    reply(0, 10); // 以前的 BUSY：只有一个字节
    await expect(a).rejects.toMatchObject({ name: 'ProtocolError' });
  });

  test('原因的编号按类别分段：只看原因就知道是哪一类；不认识的编号也有名字', () => {
    expect([0, 1, 15, 16, 31, 32, 63, 64, 95, 96, 255].map(replyOf)).toEqual([
      Reply.OK, Reply.BAD_FRAME, Reply.BAD_FRAME, Reply.NO_COMMAND, Reply.NO_COMMAND, Reply.BAD_REQUEST, Reply.BAD_REQUEST,
      Reply.NOT_NOW, Reply.NOT_NOW, Reply.FAILED, Reply.FAILED,
    ]);
    // 整张表和固件的逐个对照在 test/protocol/failures.test.ts（对照数据里的 reasons）
    expect(new Set(Object.values(Why)).size).toBe(Object.keys(Why).length);
    expect([replyName(4), replyName(9), whyName(64), whyName(200)]).toEqual(['NOT_NOW', 'UNKNOWN_STATUS_9', 'WALKING', 'UNKNOWN_REASON_200']);
  });

  test('回复的 opcode 不对时报协议错误', async () => {
    const { client, reply } = rig();
    const a = client.request(Op.STATUS);
    await flush();
    reply(0, Reply.OK, [], Op.RC);
    await expect(a).rejects.toMatchObject({ name: 'ProtocolError' });
  });

  test('关闭时正在等的和排队的都失败', async () => {
    const { client } = rig();
    const a = client.request(Op.STATUS);
    const b = client.request(Op.RC);
    await flush();
    client.close();
    await expect(a).rejects.toBeInstanceOf(ClosedError);
    await expect(b).rejects.toBeInstanceOf(ClosedError);
    await expect(client.request(Op.STATUS)).rejects.toBeInstanceOf(ClosedError);
  });

  test('写失败时这条请求失败，后面的照常发', async () => {
    let fail = true;
    const decoder = new FrameDecoder();
    const client = new BridgeClient(async (bytes) => {
      if (fail) {
        fail = false;
        throw new Error('gatt busy');
      }
      for (const f of decoder.feed(bytes)) {
        queueMicrotask(() => client.feed(encodeFrame(f.opcode | 0x80, f.seq, Uint8Array.of(0))));
      }
    }, 100);
    await expect(client.request(Op.STATUS)).rejects.toThrow('gatt busy');
    await expect(client.request(Op.STATUS)).resolves.toEqual(new Uint8Array());
  });
});
