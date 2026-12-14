// 失败的回复是"哪一类 + 原因"。对照数据来自固件那边（tools/gen_web_vectors.py）：
// kinds 是类别，reasons 是固件的整张原因表，failures 是失败回复的数据部分（状态码开头的那几个字节）。
// 配置器的表要和固件的逐个编号、逐个名字、逐个类别一致，每个原因都有中英文的话；不认识的原因按类别说。

import { describe, expect, test } from 'vitest';
import { whyText } from '../../src/i18n';
import { en } from '../../src/i18n/en';
import { zh } from '../../src/i18n/zh';
import { BridgeClient } from '../../src/link/bridgeClient';
import { toHex } from '../../src/protocol/bytes';
import { Op, Reply, replyName, replyOf, Why, whyName } from '../../src/protocol/commands';
import { ClosedError, failureOf, ReplyError, TimeoutError } from '../../src/protocol/errors';
import { encodeFrame, FrameDecoder } from '../../src/protocol/frame';
import { bytesOf, fixture, flush } from '../helpers';

interface Failure {
  bytes: string;
  decoded: { status: number; why: number; data: string };
}

const onboard = fixture<{
  kinds: { status: number; name: string }[];
  reasons: { why: number; name: string; status: number }[];
  failures: Failure[];
}>('duck-onboard-vectors.json');

describe('失败的回复：和固件的表一样', () => {
  test('类别：六个，编号和名字与固件一样', () => {
    expect(onboard.kinds).toHaveLength(6);
    expect(Object.entries(Reply).map(([name, status]) => ({ status, name }))).toEqual(onboard.kinds);
    for (const kind of onboard.kinds) {
      expect(replyName(kind.status)).toBe(kind.name);
    }
  });

  test('原因：固件的整张表，逐个编号、逐个名字、逐个类别一致；每个原因都有中英文的话', () => {
    expect(onboard.reasons).toHaveLength(34);
    // 一个不多、一个不少，顺序也一样（都按编号从小到大）
    expect(Object.entries(Why).map(([name, why]) => ({ why, name, status: replyOf(why) }))).toEqual(onboard.reasons);
    const sentences = new Set<string>();
    for (const { why, name, status } of onboard.reasons) {
      expect(whyName(why), name).toBe(name);
      const [inZh, inEn] = [(zh as Record<string, string>)[`why.${why}`], (en as Record<string, string>)[`why.${why}`]];
      expect(inZh, `why.${why} (${name}) 中文`).toBeTruthy();
      expect(inEn, `why.${why} (${name}) English`).toBeTruthy();
      expect(whyText('zh', status, why), name).toBe(inZh);
      expect(whyText('en', status, why), name).toBe(inEn);
      sentences.add(inZh!);
    }
    // 每个原因说的话都不一样：页面上分得出是哪一个
    expect(sentences.size).toBe(onboard.reasons.length);
    // 词条里也没有固件表里没有的编号
    const texted = Object.keys(zh).filter((key) => key.startsWith('why.')).map((key) => Number(key.slice(4)));
    expect(texted.sort((a, b) => a - b)).toEqual(onboard.reasons.map((r) => r.why));
  });

  /** 把一段"状态码开头的数据"当作板子的回复交给客户端，返回它抛的错 */
  async function failureOf(payload: Uint8Array, opcode: (typeof Op)[keyof typeof Op] = Op.EXCHANGE): Promise<unknown> {
    const decoder = new FrameDecoder();
    const sent: { opcode: number; seq: number }[] = [];
    const client = new BridgeClient(async (bytes) => void sent.push(...decoder.feed(bytes)), 100);
    const asked = client.request(opcode).then(
      () => null,
      (error: unknown) => error,
    );
    await flush();
    client.feed(encodeFrame(sent[0]!.opcode | 0x80, sent[0]!.seq, payload));
    return asked;
  }

  test('失败回复的字节：解出哪一类、原因，EXCHANGE 的舵机字节在 data 里；页面上说成一句话', async () => {
    expect(onboard.failures.length).toBeGreaterThan(0);
    for (const v of onboard.failures) {
      const error = await failureOf(bytesOf(v));
      expect(error, v.bytes).toBeInstanceOf(ReplyError);
      const { status, why, data } = error as ReplyError;
      expect({ status, why, data: toHex(data) }, v.bytes).toEqual(v.decoded);
      expect(replyOf(why), v.bytes).toBe(status);
      const known = (zh as Record<string, string>)[`why.${why}`];
      if (known) {
        expect(whyText('zh', status, why)).toBe(known);
      }
    }
    // 里面有带舵机字节的（EXCHANGE 失败）
    expect(onboard.failures.some((v) => v.decoded.data !== '')).toBe(true);
  });

  test('配置器不认识的原因（固件比网页新）：按类别说话', async () => {
    const unknown = onboard.failures.filter((v) => !(`why.${v.decoded.why}` in zh));
    expect(unknown.map((v) => v.decoded)).toEqual([{ status: Reply.FAILED, why: 200, data: '' }]);
    const error = (await failureOf(bytesOf(unknown[0]!))) as ReplyError;
    expect([error.status, error.why, error.message]).toEqual([Reply.FAILED, 200, 'FAILED / UNKNOWN_REASON_200']);
    expect(whyText('zh', error.status, error.why)).toBe('做了，但没成');
    expect(whyText('en', error.status, error.why)).toBe('Tried, but it did not work');
  });
});

describe('一次失败说给用户听的是哪一种（failureOf）', () => {
  test('主控板回的给原因，没回复、连接断了各一种，别的给原文：页面上不出现英文的 TimeoutError', () => {
    expect(failureOf(new ReplyError(Reply.NOT_NOW, Why.WALKING))).toEqual({ reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(failureOf(new TimeoutError(800, false))).toEqual({ lost: 'timeout' });
    expect(failureOf(new ClosedError())).toEqual({ lost: 'closed' });
    expect(failureOf(new Error('x'))).toEqual({ detail: 'x' });
    expect(failureOf('y')).toEqual({ detail: 'y' });
    expect(zh['error.timeout']).toBeTruthy();
    expect(en['error.timeout']).toBeTruthy();
  });
});
