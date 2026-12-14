import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { ReplyError } from '../../src/protocol/errors';
import {
  configuratorMayWrite,
  encodeServoPacket,
  exchangeRequest,
  isForbiddenExchange,
  parseServoPacket,
  parseServoReplies,
  Reg,
  servoRequest,
} from '../../src/protocol/servoBus';
import { ServoBus, ServoSetup, SetupError } from '../../src/modules/servoSetup/flow';
import { CENTER, DUCK_IDS, offsetForCenter, settle } from '../../src/modules/servoSetup/protocol';
import type { FakeServoBusOptions } from '../../src/modules/servoSetup/sim';
import { demoServos, FakeServoBus } from '../../src/modules/servoSetup/sim';
import type { SetupTarget } from '../../src/modules/servoSetup/store';
import {
  centerServo,
  changeServoId,
  clearResults,
  derive,
  leavePage,
  scanServos,
  useServoSetup,
  noteFor,
  viewOf,
} from '../../src/modules/servoSetup/store';
import { strings } from '../../src/modules/servoSetup/strings';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import { flush } from '../helpers';

describe('舵机包', () => {
  test('校验和和固件里的广播关扭矩包一样（src/board.c board_torque_off）', () => {
    expect([...encodeServoPacket(254, 3, [40, 0])]).toEqual([0xff, 0xff, 0xfe, 4, 3, 40, 0, 0xd2]);
    const read = servoRequest.read(1, 56, 2);
    expect(parseServoPacket(read)).toMatchObject({ id: 1, instruction: 2 });
    const two = new Uint8Array([...encodeServoPacket(1, 0, [7]), ...encodeServoPacket(2, 0, [])]);
    expect(parseServoReplies(two).map((p) => [p.id, [...p.params]])).toEqual([[1, [7]], [2, []]]);
    const bad = encodeServoPacket(1, 0, [7]);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
    expect(() => parseServoReplies(bad)).toThrow();
  });

  test('配置器只编得出不让舵机用力的写', () => {
    for (const [address, value] of [[Reg.ID, [12]], [Reg.OFFSET, [0x51, 0x0a]], [Reg.OFFSET, [0xff, 0x0f]], [Reg.LOCK, [0]], [Reg.LOCK, [1]], [Reg.TORQUE, [0]]] as const) {
      expect(configuratorMayWrite(1, address, value), `${address}`).toBe(true);
      expect(isForbiddenExchange(exchangeRequest(servoRequest.write(1, address, value), { expectReply: true, timeoutMs: 10 }))).toBe(false);
    }
    const refused: [number, number, number[]][] = [
      [1, Reg.TORQUE, [1]],
      [1, 42, [0, 8, 0, 0, 0, 0]],
      [1, 21, [5, 20]],
      [1, 50, [6]],
      [1, 51, [20]],
      [1, Reg.ID, [0]],
      [1, Reg.ID, [254]],
      [1, Reg.OFFSET, [0, 0x10]],
      [1, Reg.OFFSET, [0x51]],
      [254, Reg.TORQUE, [0]],
      [254, Reg.LOCK, [1]],
    ];
    for (const [id, address, value] of refused) {
      expect(() => servoRequest.write(id, address, value), `${id}/${address}`).toThrow();
      expect(isForbiddenExchange(exchangeRequest(encodeServoPacket(id, 3, [address, ...value]), { expectReply: false, timeoutMs: 10 }))).toBe(true);
    }
    expect(isForbiddenExchange(exchangeRequest(encodeServoPacket(254, 0x83, [40, 1, 10, 0]), { expectReply: false, timeoutMs: 10 }))).toBe(true);
    expect(isForbiddenExchange(exchangeRequest(servoRequest.read(1, 0, 7), { expectReply: true, timeoutMs: 10 }))).toBe(false);
    expect(() => exchangeRequest(servoRequest.ping(1), { expectReply: true, timeoutMs: 51 })).toThrow();
    expect(() => servoRequest.read(254, 5, 1)).toThrow();
  });

  test('偏移：当前读数 = (原始 − 偏移) mod 4096，11-16 ID 21 原始 593 → 偏移 2641 读 2048', () => {
    expect(offsetForCenter(593, 0)).toBe(2641);
    expect(offsetForCenter(2048, 2641)).toBe(2641);
    expect(offsetForCenter(2048, 0)).toBe(0);
    expect(offsetForCenter(0, 100)).toBe(2148);
  });

  test('采样：跨过 0/4095 也连续；中位数取排序后第 n/2 个', () => {
    expect(settle([4094, 2, 4094, 2])).toEqual({ median: 2, spread: 4 });
    expect(settle([1, 4095, 0])).toEqual({ median: 0, spread: 2 });
    expect(settle([100, 112, 106])).toEqual({ median: 106, spread: 12 });
  });
});

const sessions: DuckSession[] = [];
const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

async function connect(options: FakeServoBusOptions = {}, port: Port = 'usb', walking = false) {
  let now = 0;
  const bus = new FakeServoBus(options);
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: bus.handlers() });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  const servoBus = new ServoBus(session);
  const setup = new ServoSetup(servoBus, { sleep: async () => {} });
  return { bus, duck, session, servoBus, setup, tick: (ms: number) => (now += ms) };
}

describe('经模拟板子设置舵机', () => {
  test('扫描到出厂的一颗，回中：偏移让读数变成 2048、舵机没上力、锁上、写权限收回', async () => {
    const { bus, duck, setup } = await connect({ servos: [{ id: 1, raw: 3317 }] });
    expect(await setup.scan()).toEqual([1]);
    const before = await setup.inspect(1);
    expect(before).toMatchObject({ supported: true, offset: 0, lock: 1, torque: 0, position: 3317 });
    const after = await setup.center(1);
    expect(after).toMatchObject({ offset: offsetForCenter(3317, 0), position: CENTER, lock: 1, torque: 0 });
    expect(bus.armed).toBe(false);
    expect(bus.servos[0]!.raw).toBe(3317);
    expect((await setup.center(1)).offset).toBe(after.offset);
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('改编号：新编号有回答、旧编号没有、锁上；之后扫描只剩新编号', async () => {
    const { bus, duck, setup } = await connect({ servos: [{ id: 1, raw: 1000 }] });
    const after = await setup.changeId(1, 12);
    expect(after).toMatchObject({ id: 12, lock: 1, position: 1000 });
    expect(bus.servos[0]!.id).toBe(12);
    expect(await setup.scan()).toEqual([12]);
    await expect(setup.changeId(12, 12)).rejects.toMatchObject({ problem: 'sameId' });
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('新编号已经有舵机：不写；两颗同编号读的时候是坏包', async () => {
    const taken = await connect({ servos: [{ id: 1, raw: 1000 }, { id: 12, raw: 2000 }] });
    await expect(taken.setup.changeId(1, 12)).rejects.toMatchObject({ problem: 'idTaken' });
    expect(taken.bus.arms).toBe(0);
    expect(taken.bus.servos.map((s) => s.id)).toEqual([1, 12]);
    const twins = await connect({ servos: [{ id: 1, raw: 1000 }, { id: 1, raw: 2000 }] });
    await expect(twins.setup.inspect(1)).rejects.toMatchObject({ status: Reply.FAILED, why: Why.SERVO_REPLY });
  });

  test('走路时板子回 NOT_NOW / WALKING；蓝牙口也能扫描', async () => {
    const walking = await connect({}, 'usb', true);
    await expect(walking.setup.scan()).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
    const ble = await connect({ servos: [{ id: 21, raw: 2048 }] }, 'ble');
    await expect(ble.setup.scan()).resolves.toBeDefined();
  });

  test('没开写权限写偏移回 NOT_NOW / NOT_ARMED；写权限 2 秒过期；松力收回写权限', async () => {
    const { session, servoBus, tick, bus } = await connect({ servos: [{ id: 1, raw: 3317 }] });
    await expect(servoBus.write(1, Reg.OFFSET, [0, 0])).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.NOT_ARMED });
    await servoBus.arm();
    await servoBus.write(1, Reg.LOCK, [0]);
    tick(2000);
    await expect(servoBus.write(1, Reg.LOCK, [1])).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.NOT_ARMED });
    await servoBus.arm();
    await session.stop();
    expect(bus.armed).toBe(false);
  });

  test('写到一半失败：固件收回写权限，流程把舵机再锁上，照样报错', async () => {
    const { session, bus } = await connect({ servos: [{ id: 1, raw: 3317 }] });
    const failing = {
      stop: () => session.stop(),
      request: async (opcode: Parameters<DuckSession['request']>[0], payload?: Uint8Array, opts?: { extraMs?: number }) => {
        const packet = payload && opcode === Op.EXCHANGE ? parseServoPacket(payload.slice(3)) : null;
        if (packet && packet.instruction === 3 && packet.params[0] === Reg.OFFSET && bus.armed) {
          bus.disarm();
          throw new ReplyError(Reply.FAILED, Why.SERVO_SILENT);
        }
        return session.request(opcode, payload, opts);
      },
    };
    const setup = new ServoSetup(new ServoBus(failing), { sleep: async () => {} });
    await expect(setup.center(1)).rejects.toMatchObject({ status: Reply.FAILED, why: Why.SERVO_SILENT });
    expect(bus.servos[0]!.memory[Reg.LOCK]).toBe(1);
    expect(bus.servos[0]!.offset).toBe(0);
  });

  test('不是 HD1910M 的舵机不改', async () => {
    const { bus, setup } = await connect({ servos: [{ id: 1, raw: 100 }] });
    bus.servos[0]!.memory[1] = 45;
    await expect(setup.center(1)).rejects.toBeInstanceOf(SetupError);
    await expect(setup.changeId(1, 10)).rejects.toMatchObject({ problem: 'unsupported' });
    expect(bus.arms).toBe(0);
  });
});

describe('全身回中（标定页和装配教程设零点时用）', () => {
  const duckBus = (): FakeServoBusOptions => ({ servos: demoServos('duck').map((sv, i) => ({ ...sv, offset: (i * 271) % 4096 })) });

  test('15 颗都写成 2048：一次写权限、舵机没转、都锁上', async () => {
    const { bus, duck, setup } = await connect(duckBus());
    const found = await setup.scan();
    expect([...found].sort()).toEqual([...DUCK_IDS].sort());
    const raws = bus.servos.map((sv) => sv.raw);
    const before = bus.servos.map((sv) => sv.offset);
    const rows = await setup.centerDuck(found);
    expect(rows.map((r) => r.id)).toEqual(DUCK_IDS);
    for (const r of rows) {
      expect(r.after).toMatchObject({ position: CENTER, lock: 1, torque: 0 });
      expect(r.settled).toBe(true);
    }
    expect(bus.arms).toBe(1);
    expect(bus.armed).toBe(false);
    expect(bus.servos.map((sv) => sv.raw)).toEqual(raws);
    expect(rows.map((r) => r.before.offset)).toEqual(DUCK_IDS.map((id) => before[bus.servos.findIndex((sv) => sv.id === id)]));
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('读的时候有关节在动：一颗都不写，不开写权限', async () => {
    const { bus, servoBus } = await connect(duckBus());
    const knee = bus.servos.find((sv) => sv.id === 13)!;
    const setup = new ServoSetup(servoBus, { sleep: async () => void (knee.raw += 2) });
    const before = bus.servos.map((sv) => sv.offset);
    await expect(setup.centerDuck(DUCK_IDS)).rejects.toMatchObject({ problem: 'moved', vars: { ids: '13' } });
    expect(bus.arms).toBe(0);
    expect(bus.servos.map((sv) => sv.offset)).toEqual(before);
  });

  test('散布正好 12 不算动；跨过接缝的抖动也不算', async () => {
    const { bus, servoBus } = await connect(duckBus());
    const ankle = bus.servos.find((sv) => sv.id === 24)!;
    const hip = bus.servos.find((sv) => sv.id === 10)!;
    hip.raw = 4095 + hip.offset;
    let n = 0;
    const setup = new ServoSetup(servoBus, {
      sleep: async () => {
        n += 1;
        ankle.raw += n % 2 ? 12 : -12;
        hip.raw += n % 2 ? 2 : -2;
      },
    });
    const rows = await setup.centerDuck(DUCK_IDS);
    expect(rows.every((r) => r.settled)).toBe(true);
    expect(bus.arms).toBe(1);
  });

  test('不是正好机器鸭的 15 颗、读数不在 0–4095：都不写', async () => {
    const missing = await connect({ servos: demoServos('duck').slice(1) });
    await expect(missing.setup.centerDuck(await missing.setup.scan())).rejects.toMatchObject({ problem: 'notDuck', vars: { missing: '20', extra: '—' } });
    const extra = await connect({ servos: [...demoServos('duck'), { id: 1, raw: 100 }] });
    await expect(extra.setup.centerDuck(await extra.setup.scan())).rejects.toMatchObject({ problem: 'notDuck', vars: { extra: '1' } });
    expect(missing.bus.arms + extra.bus.arms).toBe(0);

    const turned = await connect(duckBus());
    const neck = turned.bus.servos.find((sv) => sv.id === 30)!;
    const read = neck.read.bind(neck);
    neck.read = (address, length) => {
      const out = read(address, length);
      if (address === Reg.POSITION) {
        out[1] = out[1]! | 0x80;
      }
      return out;
    };
    await expect(turned.setup.centerDuck(DUCK_IDS)).rejects.toMatchObject({ problem: 'badPositions', vars: { ids: '30' } });
    expect(turned.bus.arms).toBe(0);
  });

  test('写到第几颗失败：已经解锁的都再锁上，照样报错', async () => {
    const { session, bus } = await connect(duckBus());
    let offsetWrites = 0;
    const failing = {
      stop: () => session.stop(),
      request: async (opcode: Parameters<DuckSession['request']>[0], payload?: Uint8Array, opts?: { extraMs?: number }) => {
        const packet = payload && opcode === Op.EXCHANGE ? parseServoPacket(payload.slice(3)) : null;
        if (packet && packet.instruction === 3 && packet.params[0] === Reg.OFFSET && bus.armed && ++offsetWrites === 5) {
          bus.disarm();
          throw new ReplyError(Reply.FAILED, Why.SERVO_SILENT);
        }
        return session.request(opcode, payload, opts);
      },
    };
    const setup = new ServoSetup(new ServoBus(failing), { sleep: async () => {} });
    await expect(setup.centerDuck(DUCK_IDS)).rejects.toMatchObject({ status: Reply.FAILED, why: Why.SERVO_SILENT });
    expect(bus.servos.every((sv) => sv.memory[Reg.LOCK] === 1)).toBe(true);
  });
});

describe('页面的状态（store.ts）：按钮按下去，状态怎么变', () => {
  let nextSession = 1000;
  /** 每个测试一个新的连接编号，互不干扰 */
  async function page(options: FakeServoBusOptions) {
    const c = await connect(options);
    const sessionId = (nextSession += 1);
    const target: SetupTarget = { setup: c.setup, sessionId };
    return { ...c, target, sessionId, view: () => viewOf(useServoSetup.getState(), sessionId) };
  }

  test('扫描到一颗 → 显示详情；回中、改编号以后提示做成了，扫描结果跟着变', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 3317 }] });
    const scanning = scanServos(target);
    expect(view().running?.job).toBe('scan');
    await scanning;
    expect(view()).toMatchObject({ running: null, found: [1], details: { id: 1, position: 3317 }, note: null });
    expect(derive(view()).single?.id).toBe(1);

    await centerServo(target);
    expect(view().details).toMatchObject({ position: CENTER });
    expect(view().note).toMatchObject({ tone: 'ok', key: 'center.done' });

    await changeServoId(target, 12);
    expect(view()).toMatchObject({ found: [12], details: { id: 12 }, note: { tone: 'ok', key: 'id.done', vars: { old: 1, id: 12 } } });
  });

  test('出错变成提示：新编号被占了 → 清掉扫描结果，要重新扫描', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 1000 }] });
    await scanServos(target);
    useServoSetup.setState({ found: [1] });
    await changeServoId(target, 1);
    expect(view().note).toMatchObject({ tone: 'warn', key: 'problem.sameId' });
    expect(view().found).toBeNull();
  });

  test('一次只做一件事：正在回中时按扫描不起作用', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 3317 }] });
    await scanServos(target);
    const centering = centerServo(target);
    await scanServos(target);
    expect(view().running?.job).toBe('center');
    await centering;
    expect(view()).toMatchObject({ found: [1], note: { key: 'center.done' } });
  });

  test('离开页面停下扫描：不算出错，没有提示', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 3317 }] });
    const scanning = scanServos(target);
    leavePage();
    await scanning;
    expect(view()).toMatchObject({ running: null, found: null, note: null });
  });

  test('离开页面：扫描结果、详情、提示不留（回来可能换过舵机）', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 3317 }] });
    await scanServos(target);
    await centerServo(target);
    expect(view()).toMatchObject({ found: [1], details: { id: 1 }, note: { key: 'center.done' } });
    leavePage();
    expect(view()).toMatchObject({ found: null, details: null, note: null });
  });

  test('正在做事时离开：不清，做完照样写进来', async () => {
    const { target, view } = await page({ servos: [{ id: 1, raw: 3317 }] });
    await scanServos(target);
    const centering = centerServo(target);
    leavePage();
    await centering;
    expect(view()).toMatchObject({ found: [1], note: { key: 'center.done' } });
  });

  test('换了连接：看不到上次的结果；旧连接上迟到的结果也不写进来', async () => {
    const { target, sessionId } = await page({ servos: [{ id: 1, raw: 3317 }] });
    const slow = scanServos(target);
    const next = (nextSession += 1);
    clearResults(next);
    await slow;
    expect(viewOf(useServoSetup.getState(), sessionId).found).toBeNull();
    expect(viewOf(useServoSetup.getState(), next)).toMatchObject({ sessionId: next, found: null });
  });
});

test('板子回的失败 → 提示：这一页有更具体说法的几种，别的按原因说', () => {
  const failed = (status: number, why: number) => noteFor(new ReplyError(status, why));
  // 写到一半写权限没了、舵机线上出错：这一页自己的说法
  expect(failed(Reply.NOT_NOW, Why.NOT_ARMED)).toEqual({ tone: 'error', key: 'reply.notArmed' });
  expect(failed(Reply.FAILED, Why.SERVO_BUS)).toEqual({ tone: 'error', key: 'reply.busError' });
  for (const why of [Why.SERVO_SILENT, Why.SERVO_REPLY]) {
    expect(failed(Reply.FAILED, why)).toMatchObject({ tone: 'error', key: 'reply.bus' });
  }
  expect(failed(Reply.FAILED, Why.SERVO_REPLY).vars).toEqual({ name: 'SERVO_REPLY' });
  // 上着力、有程序占着舵机：现在不行，黄的，把原因交给页面说
  expect(failed(Reply.NOT_NOW, Why.WALKING)).toEqual({ tone: 'warn', key: 'reply.refused', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
  expect(failed(Reply.NOT_NOW, Why.LEASED)).toEqual({ tone: 'warn', key: 'reply.refused', reason: { status: Reply.NOT_NOW, why: Why.LEASED } });
  // 板子不让这样写（地址不在清单里、目标在标定范围外）：红的
  expect(failed(Reply.BAD_REQUEST, Why.VALUE)).toEqual({ tone: 'error', key: 'reply.refused', reason: { status: Reply.BAD_REQUEST, why: Why.VALUE } });
  expect(noteFor(new Error('x'))).toEqual({ tone: 'error', key: 'error', failure: { detail: 'x' } });
});

test('词条：中英文的键一样、占位符一样；每种问题都有文字', () => {
  const ph = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  expect(Object.keys(strings.en).sort()).toEqual(Object.keys(strings.zh).sort());
  for (const key of Object.keys(strings.zh) as (keyof typeof strings.zh)[]) {
    expect(ph(strings.en[key]), key).toEqual(ph(strings.zh[key]));
  }
  const problems = ['gone', 'unsupported', 'badPosition', 'idTaken', 'sameId', 'idUnchanged', 'oldStillAnswers', 'lockFailed', 'verifyFailed', 'servoError', 'notDuck', 'moved', 'badPositions', 'duckVerifyFailed'];
  for (const p of problems) {
    expect(`problem.${p}` in strings.zh, p).toBe(true);
  }
});
