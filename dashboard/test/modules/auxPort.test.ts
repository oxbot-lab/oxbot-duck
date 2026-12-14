import { afterEach, describe, expect, test } from 'vitest';
import { isChanged, readFailure, saveNote, waitsForRestart } from '../../src/modules/auxPort/logic';
import { auxPortRequest, choiceProblem, decodeAuxPort, inUse, Role, ROLES, savedChoice, withRole } from '../../src/modules/auxPort/protocol';
import { createAuxPortSim, FakeAuxPort, SIM_BAUDS } from '../../src/modules/auxPort/sim';
import { strings } from '../../src/modules/auxPort/strings';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { ReplyError } from '../../src/protocol/errors';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import type { Vector } from '../helpers';
import { bytesOf, fixture, flush } from '../helpers';

const onboard = fixture<{ aux_port: Vector[] }>('duck-onboard-vectors.json');

/** 一条回复（版本 3）：现在用的、保存的、从哪来；波特率表是固件的六档 */
function reply(now: [number, number], saved: [number, number], over: { source?: number; bauds?: readonly number[] } = {}) {
  const bauds = over.bauds ?? SIM_BAUDS;
  const b = new Uint8Array(13 + 4 * bauds.length);
  const view = new DataView(b.buffer);
  b.set([1, now[0], saved[0], over.source ?? 1]);
  view.setUint32(4, now[1], true);
  view.setUint32(8, saved[1], true);
  b[12] = bauds.length;
  bauds.forEach((rate, i) => view.setUint32(13 + 4 * i, rate, true));
  return decodeAuxPort(b);
}

describe('AUX_PORT', () => {
  test('回复：键和值与 onboard.py decode_aux_port() 一样', () => {
    expect(onboard.aux_port.length).toBeGreaterThan(0);
    for (const v of onboard.aux_port) {
      expect(decodeAuxPort(bytesOf(v))).toEqual(v.decoded);
    }
    expect(() => decodeAuxPort(new Uint8Array(13))).toThrow(/bytes/);
    // 别的版本不认（第一个版本发出去以前都是 1）
    const other = bytesOf(onboard.aux_port[0]!);
    other[0] = 2;
    expect(() => decodeAuxPort(other)).toThrow(/version 2/);
  });

  test('波特率表的长度看回复里的个数，不写死六档；表不全就报错', () => {
    const two = reply([Role.COMPUTER, 2000000], [Role.AUDIO, 0], { bauds: [57600, 2000000] });
    expect(two.bauds).toEqual([57600, 2000000]);
    const six = bytesOf(onboard.aux_port[0]!);
    expect(() => decodeAuxPort(six.subarray(0, six.length - 4))).toThrow(/bytes/);
  });

  test('请求：读是空的；保存是用途加波特率（小端），不是开发板时波特率发 0', () => {
    expect(auxPortRequest.read()).toHaveLength(0);
    expect([...auxPortRequest.save({ role: Role.COMPUTER, baud: 115200 })]).toEqual([3, 0x00, 0xc2, 0x01, 0x00]);
    expect([...auxPortRequest.save({ role: Role.COMPUTER, baud: 1500000 })]).toEqual([3, 0x60, 0xe3, 0x16, 0x00]);
    expect([...auxPortRequest.save({ role: Role.AUDIO, baud: 115200 })]).toEqual([2, 0, 0, 0, 0]);
    expect([...auxPortRequest.save({ role: Role.UNUSED, baud: 0 })]).toEqual([1, 0, 0, 0, 0]);
  });

  test('换用途：开发板带上波特率（保存过的优先，不然 1.5 Mbaud，表里没有就用最快的），别的清成 0', () => {
    const fresh = reply([Role.AUDIO, 0], [Role.AUDIO, 0], { source: 0 });
    expect(withRole(savedChoice(fresh), Role.COMPUTER, fresh)).toEqual({ role: Role.COMPUTER, baud: 1500000 });
    const slow = reply([Role.COMPUTER, 115200], [Role.COMPUTER, 115200]);
    expect(withRole({ role: Role.AUDIO, baud: 0 }, Role.COMPUTER, slow)).toEqual({ role: Role.COMPUTER, baud: 115200 });
    expect(withRole({ role: Role.COMPUTER, baud: 460800 }, Role.COMPUTER, slow)).toEqual({ role: Role.COMPUTER, baud: 460800 });
    expect(withRole(savedChoice(slow), Role.AUDIO, slow)).toEqual({ role: Role.AUDIO, baud: 0 });
    expect(withRole(savedChoice(slow), Role.UNUSED, slow)).toEqual({ role: Role.UNUSED, baud: 0 });
    const other = reply([Role.AUDIO, 0], [Role.AUDIO, 0], { bauds: [57600, 2000000] });
    expect(withRole(savedChoice(other), Role.COMPUTER, other)).toEqual({ role: Role.COMPUTER, baud: 2000000 });
  });

  test('板子会拒绝的选择', () => {
    const info = reply([Role.AUDIO, 0], [Role.AUDIO, 0]);
    expect(choiceProblem({ role: Role.AUDIO, baud: 0 }, info)).toBeNull();
    expect(choiceProblem({ role: Role.COMPUTER, baud: 921600 }, info)).toBeNull();
    expect(choiceProblem({ role: Role.COMPUTER, baud: 9600 }, info)).toBe('baud');
    expect(choiceProblem({ role: 4, baud: 0 }, info)).toBe('role');
    expect(choiceProblem({ role: 0, baud: 0 }, info)).toBe('role');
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
  const handlers = createAuxPortSim();
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => 0, handlers });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  const ask = async (payload: Uint8Array = new Uint8Array()) => decodeAuxPort(await session.request(Op.AUX_PORT, payload));
  return { ask, sim: handlers[0] as FakeAuxPort };
}

describe('模拟板子的 GPS 插座设置', () => {
  test('新机器鸭是语音板；保存只改"保存的"，重启以后才用', async () => {
    const { ask, sim } = await connect('usb');
    const before = await ask();
    expect([before.role, before.baud, before.saved_role, before.saved_baud, before.source]).toEqual([Role.AUDIO, 0, Role.AUDIO, 0, 0]);
    expect(before.bauds).toEqual([...SIM_BAUDS]);
    const after = await ask(auxPortRequest.save({ role: Role.COMPUTER, baud: 115200 }));
    expect([after.version, after.role, after.baud, after.saved_role, after.saved_baud]).toEqual([1, Role.AUDIO, 0, Role.COMPUTER, 115200]);
    expect(waitsForRestart(after)).toBe(true);
    sim.restart();
    const booted = await ask();
    expect([booted.role, booted.baud, booted.saved_role, booted.saved_baud, booted.source]).toEqual([Role.COMPUTER, 115200, Role.COMPUTER, 115200, 1]);
    expect(waitsForRestart(booted)).toBe(false);
  });

  test('不合规矩的回 BAD_REQUEST（用途、波特率是 VALUE，长度是 LENGTH），什么都不改', async () => {
    const { ask } = await connect('usb');
    for (const bad of [Uint8Array.of(0, 0, 0, 0, 0), Uint8Array.of(4, 0, 0, 0, 0), Uint8Array.of(3, 0x80, 0x25, 0, 0), Uint8Array.of(3, 0, 0, 0, 0), Uint8Array.of(2, 0, 0xc2, 1, 0)]) {
      await expect(ask(bad)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    }
    await expect(ask(Uint8Array.of(3, 0, 0xc2, 1))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    expect((await ask()).saved_role).toBe(Role.AUDIO);
  });

  test('走路时保存回 NOT_NOW / WALKING、读照样行；蓝牙口也能用', async () => {
    const walking = await connect('usb', true);
    await expect(walking.ask(auxPortRequest.save({ role: Role.UNUSED, baud: 0 }))).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
    await expect(walking.ask()).resolves.toMatchObject({ saved_role: Role.AUDIO });
    const ble = await connect('ble');
    await expect(ble.ask(auxPortRequest.save({ role: Role.UNUSED, baud: 0 }))).resolves.toMatchObject({ saved_role: Role.UNUSED });
  });

  test('保存次数不限：存多少次都行，最后一次的在', async () => {
    const { ask } = await connect('usb');
    for (let i = 0; i < 300; i++) {
      const role = i % 2 === 0 ? Role.UNUSED : Role.AUDIO;
      expect((await ask(auxPortRequest.save({ role, baud: 0 }))).saved_role).toBe(role);
    }
    expect((await ask()).saved_role).toBe(Role.AUDIO);
  });
});

test('词条：中英文的键一样、占位符一样；每个用途、每个来源都有文字', () => {
  const ph = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  expect(Object.keys(strings.en).sort()).toEqual(Object.keys(strings.zh).sort());
  for (const key of Object.keys(strings.zh) as (keyof typeof strings.zh)[]) {
    expect(ph(strings.en[key]), key).toEqual(ph(strings.zh[key]));
  }
  for (const role of ROLES) {
    expect(`role.${role}` in strings.zh && `roleHint.${role}` in strings.zh, `role ${role}`).toBe(true);
  }
  for (let n = 0; n <= 2; n++) {
    expect(`source.${n}` in strings.zh).toBe(true);
  }
  expect('nav' in strings.zh).toBe(true);
});

describe('页面上的判断（logic.ts）', () => {
  const reject = (status: number, why: number) => new ReplyError(status, why);

  test('读不到设置的原因：没有这条命令、板子说了为什么、别的', () => {
    expect(readFailure(reject(Reply.NO_COMMAND, Why.ABSENT))).toEqual({ key: 'port.readFailed' });
    expect(readFailure(reject(Reply.NOT_NOW, Why.FLASH_BUSY))).toEqual({ key: 'port.readRefused', reason: { status: Reply.NOT_NOW, why: Why.FLASH_BUSY } });
    expect(readFailure(new Error('断了'))).toEqual({ key: 'port.readError' });
  });

  test('等着重启：保存的和现在用的不一样（用途或者波特率）', () => {
    expect(waitsForRestart(reply([Role.AUDIO, 0], [Role.AUDIO, 0]))).toBe(false);
    expect(waitsForRestart(reply([Role.AUDIO, 0], [Role.COMPUTER, 1500000]))).toBe(true);
    expect(waitsForRestart(reply([Role.COMPUTER, 1500000], [Role.COMPUTER, 115200]))).toBe(true);
    expect(waitsForRestart(reply([Role.COMPUTER, 115200], [Role.COMPUTER, 115200]))).toBe(false);
  });

  test('有没有改动：和保存的比，不是和现在用的比', () => {
    const pending = reply([Role.AUDIO, 0], [Role.COMPUTER, 115200]);
    expect(isChanged(pending, savedChoice(pending))).toBe(false);
    expect(isChanged(pending, inUse(pending))).toBe(true);
    expect(isChanged(pending, { role: Role.COMPUTER, baud: 230400 })).toBe(true);
  });

  test('保存的结果 → 提示', () => {
    expect(saveNote(undefined, null)).toBeNull();
    expect(saveNote(reply([Role.AUDIO, 0], [Role.COMPUTER, 115200]), null)).toEqual({ tone: 'ok', key: 'port.saved' });
    expect(saveNote(reply([Role.AUDIO, 0], [Role.AUDIO, 0]), null)).toEqual({ tone: 'ok', key: 'port.savedSame' });
    // 没存上回的是失败：按原因说。"现在不行"是提醒，"做了没成"是错误
    expect(saveNote(undefined, reject(Reply.NOT_NOW, Why.WALKING))).toEqual({ tone: 'warn', key: 'port.failed', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(saveNote(undefined, reject(Reply.FAILED, Why.FLASH))).toEqual({ tone: 'error', key: 'port.failed', reason: { status: Reply.FAILED, why: Why.FLASH } });
    expect(saveNote(undefined, reject(Reply.BAD_REQUEST, Why.VALUE))).toMatchObject({ tone: 'error', key: 'port.refused' });
    expect(saveNote(undefined, new Error('断了'))).toMatchObject({ tone: 'error', key: 'port.error', failure: { detail: '断了' } });
  });
});
