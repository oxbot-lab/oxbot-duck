// 对频成没成功的判断（modules/receiver/flow.ts），和 onboard.py rx-bind 一样：链路统计超过 1 秒没更新算断了，小于 0.5 秒算连上。

import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import type { BindState } from '../../src/modules/receiver/flow';
import { nextBindState, sendFailure, sendRxBind } from '../../src/modules/receiver/flow';
import { channelRoles, staleSeconds, stepState } from '../../src/modules/receiver/logic';
import { createReceiverSim } from '../../src/modules/receiver/sim';
import type { BindTarget } from '../../src/modules/receiver/store';
import { bindViewOf, startBind, useBind } from '../../src/modules/receiver/store';
import { decodeSwitches } from '../../src/modules/receiver/protocol';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { ReplyError } from '../../src/protocol/errors';
import type { RcSnapshot } from '../../src/protocol/rc';
import { decodeRc } from '../../src/protocol/rc';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import { flush } from '../helpers';

const rc = (linkAgeMs: number | null, lq = 98): RcSnapshot =>
  ({ has_link: linkAgeMs !== null, link_age_ms: linkAgeMs, uplink_link_quality: lq }) as RcSnapshot;

test('断开 → 对频中 → 连上', () => {
  let s: BindState = { phase: 'waitingDrop', since: 0 };
  s = nextBindState(s, rc(90), 500);
  expect(s.phase).toBe('waitingDrop');
  s = nextBindState(s, rc(1200), 1500);
  expect(s).toEqual({ phase: 'binding', since: 1500 });
  s = nextBindState(s, rc(3000), 4000);
  expect(s.phase).toBe('binding');
  expect(nextBindState(s, rc(120, 100), 9000)).toEqual({ phase: 'done', lq: 100 });
});

test('从没收到过链路统计也算断了', () => {
  expect(nextBindState({ phase: 'waitingDrop', since: 0 }, rc(null), 100).phase).toBe('binding');
});

test('超时：8 秒没断、60 秒没连上', () => {
  expect(nextBindState({ phase: 'waitingDrop', since: 0 }, rc(90), 8001)).toEqual({ phase: 'failed', error: 'noDrop' });
  expect(nextBindState({ phase: 'binding', since: 0 }, rc(5000), 60001)).toEqual({ phase: 'failed', error: 'noRemote' });
});

test('板子直接拒绝：带上它说的原因（上着力、没有接收机、发不到接收机）；别的错带上文字', () => {
  for (const [status, why] of [[Reply.NOT_NOW, Why.WALKING], [Reply.NOT_NOW, Why.LEASED], [Reply.NO_COMMAND, Why.ABSENT], [Reply.FAILED, Why.RECEIVER_SEND]] as const) {
    expect(sendFailure(new ReplyError(status, why))).toEqual({ phase: 'failed', error: 'refused', reason: { status, why } });
  }
  expect(sendFailure(new Error('x'))).toEqual({ phase: 'failed', error: 'other', detail: 'Error: x' });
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
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: createReceiverSim() });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  return { session, tick: (ms: number) => (now += ms) };
}

test('模拟板子的对频：RX_BIND 以后链路统计的年龄一直变大，6 秒后恢复；上力时回 NOT_NOW / WALKING', async () => {
  const { session, tick } = await connect('ble');
  const link = async () => decodeRc(await session.client.request(Op.RC)).link_age_ms!;
  expect(await link()).toBeLessThan(500);
  await sendRxBind(session);
  tick(2000);
  expect(await link()).toBeGreaterThan(1000);
  tick(4500);
  expect(await link()).toBeLessThan(500);
  const walking = await connect('usb', true);
  await expect(sendRxBind(walking.session)).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
});

describe('页面上的判断（logic.ts）', () => {
  test('对频的三步各显示成什么样', () => {
    const steps = (state: BindState) => (['send', 'drop', 'remote'] as const).map((step) => stepState(state, step));
    expect(steps({ phase: 'sending' })).toEqual(['active', 'pending', 'pending']);
    expect(steps({ phase: 'waitingDrop', since: 0 })).toEqual(['done', 'active', 'pending']);
    expect(steps({ phase: 'binding', since: 0 })).toEqual(['done', 'done', 'active']);
    expect(steps({ phase: 'done', lq: 99 })).toEqual(['done', 'done', 'done']);
    expect(steps({ phase: 'failed', error: 'refused', reason: { status: Reply.NOT_NOW, why: Why.WALKING } })).toEqual(['failed', 'pending', 'pending']);
    expect(steps({ phase: 'failed', error: 'noDrop' })).toEqual(['done', 'failed', 'pending']);
    expect(steps({ phase: 'failed', error: 'noRemote' })).toEqual(['done', 'done', 'failed']);
  });

  test('通道的用途：读不到开关只标固定的；读到了加上装着动作的位置的开关', () => {
    const fixed = { 1: { key: 'remote.sideways' }, 2: { key: 'remote.forward' }, 4: { key: 'remote.turn' }, 5: { key: 'remote.power' }, 8: { key: 'remote.mouth' } };
    expect(channelRoles(undefined, () => true)).toEqual(fixed);
    // 每个位置上的模型的开关（SWITCHES 版本 4）：位置 1 CH7、2 CH10、4 CH6、5 CH9
    const slots = [0, 7, 10, 0, 6, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const info = decodeSwitches(Uint8Array.of(1, 1, ...slots, 0x60, 0xff));
    const roles = channelRoles(info, () => true);
    expect(Object.keys(roles).map(Number).sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10]);
    expect([roles[7], roles[10], roles[6], roles[9]]).toEqual([{ slot: 1 }, { slot: 2 }, { slot: 4 }, { slot: 5 }]);
    // 只标装着动作的位置：位置 2、5 空着，它们的通道不标
    const some = channelRoles(info, (slot) => slot === 1 || slot === 4);
    expect([some[7], some[6], some[10], some[9]]).toEqual([{ slot: 1 }, { slot: 4 }, undefined, undefined]);
  });

  test('链路统计超过 1 秒没更新才算旧；没有链路不算', () => {
    expect(staleSeconds(rc(1500))).toBe(1.5);
    expect(staleSeconds(rc(1000))).toBeNull();
    expect(staleSeconds(rc(null))).toBeNull();
    expect(staleSeconds(null)).toBeNull();
  });
});

describe('对频的进度（store.ts）', () => {
  let nextSession = 3000;
  /** 等 store 里的循环走几步 */
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(ok()).toBe(true);
  };

  /** 假的连接：记下发了几次命令、登记了几次 RC；时钟和 RC 由测试拨 */
  function fake(reply: () => Promise<Uint8Array> = async () => new Uint8Array()) {
    const sessionId = (nextSession += 1);
    const duck = { sessionId, rc: rc(90) as RcSnapshot | null };
    const counts = { requests: 0, wants: 0, released: 0 };
    let now = 0;
    const target: BindTarget = {
      session: {
        request: () => {
          counts.requests += 1;
          return reply();
        },
        want: () => {
          counts.wants += 1;
          return () => void (counts.released += 1);
        },
      },
      sessionId,
      duck: { getState: () => duck },
      now: () => now,
      everyMs: 1,
    };
    return { target, duck, counts, view: () => bindViewOf(useBind.getState(), sessionId), clock: (ms: number) => (now = ms) };
  }

  test('发命令 → 等链路断 → 等遥控器 → 成功；等的时候自己登记读 RC，完了取消', async () => {
    const { target, duck, counts, view, clock } = fake();
    const binding = startBind(target);
    expect(view().phase).toBe('sending');
    await until(() => view().phase === 'waitingDrop');
    expect(counts.wants).toBe(1);
    clock(1500);
    duck.rc = rc(1200);
    await until(() => view().phase === 'binding');
    duck.rc = rc(120, 100);
    await binding;
    expect(view()).toEqual({ phase: 'done', lq: 100 });
    expect(counts.released).toBe(1);
  });

  test('板子拒绝：直接失败，不等 RC', async () => {
    const { target, counts, view } = fake(() => Promise.reject(new ReplyError(Reply.NOT_NOW, Why.WALKING)));
    await startBind(target);
    expect(view()).toEqual({ phase: 'failed', error: 'refused', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(counts.wants).toBe(0);
  });

  test('8 秒链路没断：失败', async () => {
    const { target, view, clock } = fake();
    const binding = startBind(target);
    await until(() => view().phase === 'waitingDrop');
    clock(8001);
    await binding;
    expect(view()).toMatchObject({ phase: 'failed', error: 'noDrop' });
  });

  test('正在对频时再按不起作用', async () => {
    const { target, duck, counts, view } = fake();
    const binding = startBind(target);
    await until(() => view().phase === 'waitingDrop');
    await startBind(target);
    expect(counts.requests).toBe(1);
    duck.rc = rc(1200);
    await until(() => view().phase === 'binding');
    duck.rc = rc(100);
    await binding;
  });

  test('换了连接：不再看 RC，取消登记；新连接上看到的是没对过频', async () => {
    const { target, duck, counts, view } = fake();
    const binding = startBind(target);
    await until(() => view().phase === 'waitingDrop');
    duck.sessionId += 1;
    await binding;
    expect(counts.released).toBe(1);
    expect(bindViewOf(useBind.getState(), duck.sessionId)).toEqual({ phase: 'idle' });
  });
});
