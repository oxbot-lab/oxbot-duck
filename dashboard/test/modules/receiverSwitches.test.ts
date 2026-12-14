import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { channelOf, choiceProblem, switchesRequest, currentSwitches, decodeSwitches, withChannel } from '../../src/modules/receiver/protocol';
import { fillRecommended, hiddenChannels, isChanged, readFailure, saveNote, visibleChoice } from '../../src/modules/receiver/logic';
import { DEMO_CHANNELS, FakeSwitches } from '../../src/modules/receiver/sim';
import { ReplyError } from '../../src/protocol/errors';
import { strings } from '../../src/modules/receiver/strings';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import type { Vector } from '../helpers';
import { bytesOf, fixture, flush } from '../helpers';

const onboard = fixture<{ switches: Vector[] }>('duck-onboard-vectors.json');

/** 15 个位置的通道：给了的几个位置是这个通道，别的 0（没有开关） */
const slots = (set: Record<number, number> = {}): number[] => Array.from({ length: 15 }, (_, slot) => set[slot] ?? 0);
/** 模型库推荐的那几个开关，照默认装法的位置：位置 1 CH7、2 CH10、4 CH6、5 CH11、6 CH9 */
const DEFAULTS = slots({ 1: 7, 2: 10, 4: 6, 5: 11, 6: 9 });

/** 版本 4 的回复：保存的；每个位置上的模型的开关；CH6、CH7、CH9–CH16 能用 */
const reply = () => Uint8Array.of(1, 1, ...DEFAULTS, 0x60, 0xff);

describe('SWITCHES', () => {
  test('回复：键和值与 onboard.py decode_switches() 一样', () => {
    expect(onboard.switches.length).toBeGreaterThan(0);
    for (const v of onboard.switches) {
      expect(bytesOf(v)).toHaveLength(19);
      expect(decodeSwitches(bytesOf(v))).toEqual(v.decoded);
    }
    expect(() => decodeSwitches(new Uint8Array(18))).toThrow(/bytes/);
    // 上一版（35 字节，版本 3，带默认和还能存几次）不认
    expect(() => decodeSwitches(Uint8Array.of(3, 1, 200, ...DEFAULTS, ...DEFAULTS, 0x60, 0xff))).toThrow(/version 3/);
    const v3 = reply();
    v3[0] = 3;
    expect(() => decodeSwitches(v3)).toThrow(/version 3/);
  });

  test('请求：保存 15 个字节，按位置；没有开关的位置是 0', () => {
    expect(switchesRequest.read()).toHaveLength(0);
    expect([...switchesRequest.save(slots({ 1: 9, 2: 10, 4: 6, 7: 11 }))]).toEqual([0, 9, 10, 0, 6, 0, 0, 11, 0, 0, 0, 0, 0, 0, 0]);
    // 短了的当 0
    expect([...switchesRequest.save([0, 7])]).toEqual(slots({ 1: 7 }));
    expect(channelOf(DEFAULTS, 4)).toBe(6);
    expect(channelOf(DEFAULTS, 20)).toBe(0);
    expect(withChannel(DEFAULTS, 4, 12)).toEqual(slots({ 1: 7, 2: 10, 4: 12, 5: 11, 6: 9 }));
    expect(withChannel(DEFAULTS, 1, 0)).toEqual(slots({ 2: 10, 4: 6, 5: 11, 6: 9 }));
  });

  test('检查：位置 0（走路模型）不能有开关；有开关的通道要能用、互不相同；没开关的几个 0 不算重复', () => {
    const allowed = [6, 7, 9, 10, 11];
    expect(choiceProblem(DEFAULTS, allowed)).toBeNull();
    expect(choiceProblem(slots(), allowed)).toBeNull();
    expect(choiceProblem(slots({ 3: 11, 14: 9 }), allowed)).toBeNull();
    expect(choiceProblem(slots({ 1: 7, 4: 7 }), allowed)).toBe('same');
    expect(choiceProblem(slots({ 2: 9, 13: 9 }), allowed)).toBe('same');
    expect(choiceProblem(slots({ 1: 5 }), allowed)).toBe('notAllowed');
    expect(choiceProblem(slots({ 1: 12 }), allowed)).toBe('notAllowed');
    expect(choiceProblem(slots({ 0: 7 }), allowed)).toBe('notAllowed');
  });

  test('现在的：每个位置上的模型一个通道', () => {
    const duck = decodeSwitches(reply());
    expect(currentSwitches(duck)).toEqual(DEFAULTS);
    expect([duck.source, duck.allowed]).toEqual([1, [6, 7, 9, 10, 11, 12, 13, 14, 15, 16]]);
  });

  test('按推荐填：推荐的通道没被别的动作用着才换，没推荐的、没列出来的位置不动', () => {
    const recommended = (slot: number) => DEFAULTS[slot] ?? 0;
    expect(fillRecommended(slots(), [1, 2, 4], recommended)).toEqual(slots({ 1: 7, 2: 10, 4: 6 }));
    // 位置 4 已经用着 CH7：位置 1 的推荐 CH7 不填
    expect(fillRecommended(slots({ 4: 7 }), [1, 4], recommended)).toEqual(slots({ 4: 6 }));
    expect(fillRecommended(slots({ 4: 7, 9: 12 }), [1, 2], recommended)).toEqual(slots({ 2: 10, 4: 7, 9: 12 }));
    expect(fillRecommended(slots({ 3: 13 }), [3], recommended)).toEqual(slots({ 3: 13 }));
  });
});

const sessions: DuckSession[] = [];
const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

async function connect(port: Port, walking = false) {
  let now = 0;
  const sim = new FakeSwitches();
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: [sim] });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  const controls = async (payload: Uint8Array = new Uint8Array()) => decodeSwitches(await session.request(Op.SWITCHES, payload));
  return { duck, session, sim, controls, tick: (ms: number) => (now += ms) };
}

describe('模拟板子的开关设置', () => {
  test('读、保存、保存后生效；不合理的回 BAD_REQUEST（通道是 VALUE，长度是 LENGTH）', async () => {
    const { controls } = await connect('usb');
    const before = await controls();
    expect([before.channels, before.source]).toEqual([DEMO_CHANNELS, 1]);
    expect(before.allowed).toEqual([6, 7, 9, 10, 11, 12, 13, 14, 15, 16]);
    await expect(controls(switchesRequest.save(slots({ 1: 9, 5: 9 })))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    const chosen = slots({ 1: 11, 2: 10, 4: 6, 5: 12, 9: 13 });
    const after = await controls(switchesRequest.save(chosen));
    expect([after.channels, after.source]).toEqual([chosen, 1]);
    await expect(controls(Uint8Array.from(slots({ 1: 5 })))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(controls(Uint8Array.from(slots({ 1: 11, 2: 11 })))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(controls(Uint8Array.from(slots({ 1: 17 })))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    // 走路模型的位置不能有开关
    await expect(controls(Uint8Array.from(slots({ 0: 11 })))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    // 4 个字节（上一版按动作）和固件一样不收
    await expect(controls(Uint8Array.of(7, 10, 6, 9))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    await expect(controls()).resolves.toMatchObject({ channels: chosen });
  });

  test('走路时保存回 NOT_NOW / WALKING、读照样行；蓝牙口也能用', async () => {
    const walking = await connect('usb', true);
    await expect(walking.controls(switchesRequest.save(slots({ 1: 9, 2: 10 })))).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
    await expect(walking.controls()).resolves.toMatchObject({ channels: DEMO_CHANNELS });
    const ble = await connect('ble');
    await expect(ble.controls()).resolves.toMatchObject({ version: 1 });
  });
});

test('词条：中英文的键一样、占位符一样；来源的每个编号都有文字', () => {
  const ph = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  expect(Object.keys(strings.en).sort()).toEqual(Object.keys(strings.zh).sort());
  for (const key of Object.keys(strings.zh) as (keyof typeof strings.zh)[]) {
    expect(ph(strings.en[key]), key).toEqual(ph(strings.zh[key]));
  }
  for (let n = 0; n <= 3; n++) {
    expect(`controlsSource.${n}` in strings.zh).toBe(true);
  }
  expect('nav' in strings.zh).toBe(true);
});

describe('页面上的判断（logic.ts）', () => {
  const info = () => decodeSwitches(reply());
  const reject = (status: number, why: number) => new ReplyError(status, why);

  test('读不到设置的原因：没有这条命令、板子说了为什么、别的', () => {
    expect(readFailure(reject(Reply.NO_COMMAND, Why.ABSENT))).toEqual({ key: 'controls.readFailed' });
    expect(readFailure(reject(Reply.NOT_NOW, Why.FLASH_BUSY))).toEqual({ key: 'controls.readRefused', reason: { status: Reply.NOT_NOW, why: Why.FLASH_BUSY } });
    expect(readFailure(new Error('断了'))).toEqual({ key: 'controls.readError' });
  });

  test('保存的结果 → 提示', () => {
    expect(saveNote(undefined, null)).toBeNull();
    expect(saveNote(info(), null)).toEqual({ tone: 'ok', key: 'controls.saved' });
    // 没存上回的是失败：按原因说。"现在不行"是提醒，"做了没成"是错误
    expect(saveNote(undefined, reject(Reply.NOT_NOW, Why.WALKING))).toEqual({ tone: 'warn', key: 'controls.failed', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(saveNote(undefined, reject(Reply.FAILED, Why.FLASH))).toEqual({ tone: 'error', key: 'controls.failed', reason: { status: Reply.FAILED, why: Why.FLASH } });
    expect(saveNote(undefined, reject(Reply.BAD_REQUEST, Why.VALUE))).toMatchObject({ key: 'controlsProblem.notAllowed' });
    expect(saveNote(undefined, new Error('断了'))).toMatchObject({ tone: 'error', key: 'controls.error', failure: { detail: '断了' } });
  });

  test('有没有改动：15 个位置都看', () => {
    expect(isChanged(info(), DEFAULTS)).toBe(false);
    expect(isChanged(info(), withChannel(DEFAULTS, 1, 11))).toBe(true);
    expect(isChanged(info(), withChannel(DEFAULTS, 14, 11))).toBe(true);
    expect(isChanged(info(), withChannel(DEFAULTS, 5, 0))).toBe(true);
    expect(isChanged(info(), slots({ 1: 7, 2: 6, 4: 10, 5: 9 }))).toBe(true);
  });
});

describe('只显示装着手动动作的位置（logic.ts 的 visibleChoice、hiddenChannels）', () => {
  // 删掉了位置 1 的啄地、又装了起身（不用开关）：板子上位置 1 还记着 CH7
  const info = { ...decodeSwitches(new FakeSwitches().handle(new Uint8Array(0), {} as never)[1]), channels: [0, 7, 10, 0, 6, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
  const shown = [2, 4, 5];

  test('没显示的位置的通道不算数：别的动作能用 CH7，保存时一起清掉', () => {
    const choice = visibleChoice(withChannel(info.channels, 2, 7), shown);
    expect(choiceProblem(choice, info.allowed)).toBeNull();
    expect(channelOf(choice, 1)).toBe(0);
    expect(Array.from(switchesRequest.save(choice))).toEqual([0, 0, 7, 0, 6, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    // 不清掉的话：两个位置都是 CH7，板子会拒绝
    expect(choiceProblem(withChannel(info.channels, 2, 7), info.allowed)).toBe('same');
  });

  test('板子上留在没显示的位置上的通道要提示；什么都不改也能保存（把它清掉）', () => {
    expect(hiddenChannels(info, shown)).toEqual([7]);
    expect(isChanged(info, visibleChoice(info.channels, shown))).toBe(true);
    expect(hiddenChannels(info, [1, 2, 4, 5])).toEqual([]);
    expect(isChanged(info, visibleChoice(info.channels, [1, 2, 4, 5]))).toBe(false);
  });
});
