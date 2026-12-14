import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import type { ActionButton, DriveIntent } from '../../src/modules/drive/logic';
import { actionEnabled, afterReply, CENTRED, enabled, IDLE_INTENT, inputOf, leavingLimps, mergeSticks, moving, PULSE_MS, pulse, stand, standChecks, STAND_WAIT_MS, sticksFromKeys, toggleHold } from '../../src/modules/drive/logic';
import type { StandFacts } from '../../src/modules/drive/logic';
import { JOINTS } from '../../src/protocol/joints';
import type { DriveInput, DriveReply } from '../../src/modules/drive/protocol';
import { decodeDrive, decodeDriveRequest, encodeDrive } from '../../src/modules/drive/protocol';
import { createDriveSim } from '../../src/modules/drive/sim';
import { goLimp, pressAction, setPad, standUp, startDriving, toggleHoldAction, useDrive } from '../../src/modules/drive/store';
import { installModel } from '../../src/modules/models/flow';
import type { ModelParams } from '../../src/modules/models/protocol';
import { modelsRequest, WALK_SLOT } from '../../src/modules/models/protocol';
import { askModels } from '../../src/modules/models/queries';
import { createModelsSim, makeModelFile, PRESETS } from '../../src/modules/models/sim';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { ReplyError } from '../../src/protocol/errors';
import type { DuckStatus } from '../../src/protocol/status';
import { BusUser, decodeStatus, DuckState } from '../../src/protocol/status';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import type { Vector } from '../helpers';
import { bytesOf, fixture, flush } from '../helpers';

const onboard = fixture<{ drive: Vector[] }>('duck-onboard-vectors.json');

const input = (over: Partial<DriveInput> = {}): DriveInput => ({
  on: false, mouth: false, action: 0, forward: 0, left: 0, turn: 0, ...over,
});
/** 判断只看回复（一份 STATUS）里的谁在用舵机、状态、停止原因 */
const reply = (over: Partial<DriveReply> = {}): DriveReply => ({ bus_user: BusUser.FREE, state: DuckState.LIMP, last_stop: 0, ...over }) as DriveReply;

describe('DRIVE', () => {
  test('回复是一份 STATUS：键和值与 onboard.py decode_drive() 一样，六种"谁在用舵机"都有', () => {
    expect(onboard.drive.map((v) => (v.decoded as { bus_user: number }).bus_user)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const v of onboard.drive) {
      expect(bytesOf(v)).toHaveLength(102);
      const got = decodeDrive(bytesOf(v)) as unknown as Record<string, unknown>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(v.decoded).sort());
      for (const [key, want] of Object.entries(v.decoded)) {
        if (key === 'tilt_deg' && want !== null) {
          expect(Math.abs((got.tilt_deg as number) - (want as number))).toBeLessThan(1e-9);
        } else {
          expect(got[key], key).toEqual(want);
        }
      }
      expect(decodeDrive(bytesOf(v))).toEqual(decodeStatus(bytesOf(v)));
    }
    expect(() => decodeDrive(new Uint8Array(4))).toThrow(/version|bytes/);
  });

  test('请求 5 字节（版本 3）：站起、张嘴两位，按着哪个位置的动作，摇杆 −100..100，超过的夹住；板子那边读回来一样', () => {
    const all = input({ on: true, mouth: true, action: 14, forward: 1, left: -0.5, turn: 2 });
    expect([...encodeDrive(all)]).toEqual([0x03, 14, 100, 0xce, 100]);
    expect(decodeDriveRequest(encodeDrive(all))).toEqual({ ...all, turn: 1 });
    expect([...encodeDrive(input({ on: true, forward: -1, turn: Number.NaN }))]).toEqual([1, 0, 0x9c, 0, 0]);
    expect(decodeDriveRequest(Uint8Array.of(1, 4, 0, 0, 0))).toEqual(input({ on: true, action: 4 }));
    expect(decodeDriveRequest(Uint8Array.of(0x04, 0, 0, 0, 0))).toBeNull(); // 只有两个标志位
    expect(decodeDriveRequest(Uint8Array.of(1, 15, 0, 0, 0))).toBeNull(); // 没有位置 15
    expect(decodeDriveRequest(Uint8Array.of(1, 0, 101, 0, 0))).toBeNull();
    expect(decodeDriveRequest(Uint8Array.of(1, 0, 0, 0))).toBeNull(); // 上一版的 4 字节
  });
});

describe('控制页的判断', () => {
  test('平时发站起关；没站起时摇杆、张嘴、动作都不发；一般的动作只按一会儿，按住的一直按着', () => {
    expect(inputOf({ ...IDLE_INTENT, mouth: true, hold: 4 }, { forward: 1, left: 0, turn: 0 }, 0)).toEqual(input());
    const on = { ...IDLE_INTENT, on: true, driving: true, mouth: true };
    expect(inputOf(on, { forward: 1, left: 0, turn: 0 }, 0)).toEqual(input({ on: true, mouth: true, forward: 1 }));
    const pecking = pulse(on, 1, 1000);
    expect(inputOf(pecking, CENTRED, 1000 + PULSE_MS - 1).action).toBe(1);
    expect(inputOf(pecking, CENTRED, 1000 + PULSE_MS).action).toBe(0);
    // 按了一下的过了时间，下一份回复以后就没了
    expect(afterReply(pecking, reply({ bus_user: BusUser.THIS_DRIVES, state: DuckState.ACTING }), 1000 + PULSE_MS).pulse).toBeNull();
    // 按住的：开着一直发它的位置，再按一下松开
    const sitting = toggleHold(on, 4);
    expect([sitting.hold, inputOf(sitting, CENTRED, 1e9).action]).toEqual([4, 4]);
    expect(toggleHold(sitting, 4).hold).toBeNull();
    expect(toggleHold(sitting, 6).hold).toBe(6);
  });

  test('回复以后：轮到这个连接、这一次结束就回到站起关、点了站起却一直没轮到也回到关', () => {
    let i: DriveIntent = stand(0);
    i = afterReply(i, reply(), 100); // 站起前的那次回复：还在等
    expect(i.on).toBe(true);
    i = afterReply(i, reply({ bus_user: BusUser.THIS_DRIVES, state: DuckState.STANDING_UP }), 200);
    expect([i.on, i.driving, i.standAt]).toEqual([true, true, null]);
    i = afterReply(i, reply({ bus_user: BusUser.FREE, state: DuckState.STOPPED, last_stop: 4 }), 300); // 倾斜
    expect(i).toEqual(IDLE_INTENT);
    // 摇杆没回中、自检没过……一直没轮到：放弃
    i = afterReply(stand(0), reply({ state: DuckState.STOPPED, last_stop: 9 }), STAND_WAIT_MS + 1);
    expect(i).toEqual(IDLE_INTENT);
    // 遥控器在控制时点不了站起
    expect(enabled('stand', reply({ bus_user: BusUser.REMOTE, state: DuckState.WALKING }), IDLE_INTENT, CENTRED)).toBe(false);
    // 有程序直接控制着舵机（ARM）时也点不了：没人控制才行
    expect(enabled('stand', reply({ bus_user: BusUser.OTHER_LEASE }), IDLE_INTENT, CENTRED)).toBe(false);
  });

  test('起身卡住松力等待时保留本次控制权，清空嘴和动作指令', () => {
    const active = { ...stand(0), driving: true, mouth: true, hold: 4 };
    const waiting = afterReply(active, reply({ bus_user: BusUser.THIS_DRIVES, state: DuckState.STALL_RETRY }), 100);
    expect(waiting).toMatchObject({ on: true, driving: true, mouth: false, hold: null });
    const stopped = afterReply(waiting, reply({ bus_user: BusUser.FREE, state: DuckState.STOPPED }), 4100);
    expect(stopped).toEqual(IDLE_INTENT);
  });

  test('离开这一页会松力：只在这个连接让它上着力时（站起、走、做动作、摔倒后摆站姿）', () => {
    for (const state of [DuckState.STANDING_UP, DuckState.WALKING, DuckState.ACTING, DuckState.FALLEN]) {
      expect(leavingLimps(reply({ bus_user: BusUser.THIS_DRIVES, state }))).toBe(true);
    }
    for (const state of [DuckState.BOOT, DuckState.LIMP, DuckState.STOPPED, DuckState.STALL_RETRY]) {
      expect(leavingLimps(reply({ bus_user: BusUser.THIS_DRIVES, state }))).toBe(false);
    }
    // 遥控器、别的连接在控制：这一页走开它照样站着
    expect(leavingLimps(reply({ bus_user: BusUser.REMOTE, state: DuckState.WALKING }))).toBe(false);
    expect(leavingLimps(reply({ bus_user: BusUser.OTHER_DRIVES, state: DuckState.WALKING }))).toBe(false);
    expect(leavingLimps(null)).toBe(false);
  });

  test('按钮：站起要松力、没人控制、摇杆回中；动作要这个连接在控制、在走、模型就绪；参数要回中的动作还要摇杆回中', () => {
    expect(enabled('stand', reply(), IDLE_INTENT, CENTRED)).toBe(true);
    expect(enabled('stand', reply(), IDLE_INTENT, { ...CENTRED, forward: 0.5 })).toBe(false);
    expect(enabled('stand', null, IDLE_INTENT, CENTRED)).toBe(false);
    expect(enabled('limp', null, IDLE_INTENT, CENTRED)).toBe(true);
    const walking = reply({ bus_user: BusUser.THIS_DRIVES, state: DuckState.WALKING });
    const on = { ...IDLE_INTENT, on: true, driving: true };
    const pushed = { ...CENTRED, forward: 0.6 };
    // 默认装法的四个手动动作：都要摇杆先回中（啄地以前不要）
    const buttons: ActionButton[] = [
      { slot: 1, hold: false, ready: true },
      { slot: 2, hold: false, ready: true },
      { slot: 4, hold: true, ready: true },
      { slot: 5, hold: false, ready: true },
    ];
    const [pick, roll, sit] = buttons as [ActionButton, ActionButton, ActionButton];
    expect(buttons.map((b) => actionEnabled(b, walking, on, pushed))).toEqual([false, false, false, false]);
    expect(enabled('mouth', walking, on, pushed)).toBe(true);
    expect(buttons.map((b) => actionEnabled(b, walking, on, CENTRED))).toEqual([true, true, true, true]);
    // 按了一个，在做的时候别的不能按
    expect(actionEnabled(pick, walking, pulse(on, 2, 0), CENTRED)).toBe(false);
    // 模型没就绪（STATUS 里这个位置不是 1）
    expect(actionEnabled({ ...pick, ready: false }, walking, on, CENTRED)).toBe(false);
    // 坐着（按住的开着）：只能松开它，摇杆推着也行；别的都不能按
    const sitting = reply({ bus_user: BusUser.THIS_DRIVES, state: DuckState.ACTING, action_slot: 4 });
    const held = toggleHold(on, 4);
    expect([actionEnabled(sit, sitting, held, pushed), actionEnabled(pick, sitting, held, CENTRED), actionEnabled(roll, walking, held, CENTRED)]).toEqual([true, false, false]);
    expect(enabled('mouth', sitting, held, CENTRED)).toBe(false);
    expect(moving(sitting)).toBe(true);
    expect(moving(walking)).toBe(false);
    expect(actionEnabled(pick, reply({ bus_user: BusUser.OTHER_DRIVES, state: DuckState.WALKING }), on, CENTRED)).toBe(false);
    expect(actionEnabled(pick, null, on, CENTRED)).toBe(false);
  });

  test('键盘当摇杆；屏幕摇杆和键盘合起来取推得多的', () => {
    expect(sticksFromKeys(new Set(['KeyW', 'KeyA', 'KeyE']))).toEqual({ forward: 1, left: 1, turn: -1 });
    expect(sticksFromKeys(new Set(['KeyW', 'KeyS']))).toEqual(CENTRED);
    expect(mergeSticks({ forward: 0.3, left: 0, turn: -0.2 }, { forward: -1, left: 0, turn: 0 })).toEqual({ forward: -1, left: 0, turn: -0.2 });
  });
});

const sessions: DuckSession[] = [];
const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
let stopLoop: (() => void) | null = null;
afterEach(async () => {
  stopLoop?.();
  stopLoop = null;
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

/** 演示板子的模型（走路 0、啄地 1、起身 3）之外再装的：前滚翻 2、坐站 4（和默认装法一样） */
const EXTRA: Record<number, ModelParams> = { 2: PRESETS.roll, 4: PRESETS.sit };

async function connect(port: Port, walking = false, onStatus?: (s: DuckStatus) => void) {
  let now = 0;
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: [...createDriveSim(), ...createModelsSim()] });
  const session = new DuckSession(duck, onStatus ? { ...quiet, status: onStatus } : quiet);
  sessions.push(session);
  await session.start();
  await flush();
  if (!walking) {
    for (const [slot, params] of Object.entries(EXTRA)) {
      await installModel(askModels(session), Number(slot), makeModelFile(params), { sleep: async (ms) => void (now += ms) });
    }
  }
  const drive = async (payload: Uint8Array) => decodeDrive(await session.request(Op.DRIVE, payload));
  const read = async () => decodeStatus(await session.request(Op.STATUS));
  /** 像控制页那样每 100 ms 发一次，发 ms 这么久 */
  const hold = async (ms: number, payload: Uint8Array) => {
    for (let t = 0; t < ms; t += 100) {
      now += 100;
      await drive(payload);
    }
  };
  return { duck, session, drive, read, hold, tick: (ms: number) => (now += ms), now: () => now };
}

describe('模拟板子的 DRIVE', () => {
  test('网页让它站起、走、停发 1 秒松力（14）；先要见到站起关', async () => {
    const { drive, read, hold, tick } = await connect('ble');
    expect(await read()).toMatchObject({ bus_user: BusUser.FREE, state: DuckState.LIMP });
    expect(await drive(encodeDrive(input({ on: true })))).toMatchObject({ bus_user: BusUser.FREE }); // 还没见到关
    await drive(encodeDrive(input()));
    expect(await drive(encodeDrive(input({ on: true })))).toMatchObject({ version: 1, bus_user: BusUser.THIS_DRIVES, state: DuckState.STANDING_UP });
    await hold(3000, encodeDrive(input({ on: true })));
    const walking = await drive(encodeDrive(input({ on: true, forward: 1 })));
    expect(walking).toMatchObject({ state: DuckState.WALKING });
    // 回复就是 STATUS：和接着读的一份说的一样（遥控数据的年龄每次不同）
    expect(await read()).toMatchObject({ version: 1, bus_user: walking.bus_user, state: walking.state, last_stop: walking.last_stop });
    tick(1100);
    expect(await read()).toMatchObject({ bus_user: BusUser.FREE, state: DuckState.STOPPED, last_stop: 14 });
  });

  test('站起关了松力（15），摇杆没回中不站起（9），动作开关要走起来 1 秒、先关后开', async () => {
    const { drive, hold } = await connect('usb');
    const on = encodeDrive(input({ on: true }));
    const pick = encodeDrive(input({ on: true, action: 1 }));
    await drive(encodeDrive(input()));
    expect(await drive(encodeDrive(input({ on: true, forward: 0.5 })))).toMatchObject({ state: DuckState.STOPPED, last_stop: 9 });
    await drive(encodeDrive(input()));
    await drive(on);
    await hold(3000, on);
    expect(await drive(pick)).toMatchObject({ state: DuckState.WALKING }); // 刚走起来：这次作废
    await hold(1000, pick);
    expect(await drive(pick)).toMatchObject({ state: DuckState.WALKING }); // 要再关一次
    await drive(on);
    // 做的是位置 1 的动作（啄地，3.6 秒）：状态是"做动作"，偏移 5 说是哪个位置
    expect(await drive(pick)).toMatchObject({ state: DuckState.ACTING, action_slot: 1 });
    await hold(3600, on);
    expect(await drive(encodeDrive(input({ on: true })))).toMatchObject({ state: DuckState.WALKING, action_slot: 0 });
    expect(await drive(encodeDrive(input()))).toMatchObject({ bus_user: BusUser.FREE, state: DuckState.STOPPED, last_stop: 15 });
  });

  test('没有能用的走路模型（位置 0 清掉了）不站起（10），关一次再开还是 10；装回来才站起', async () => {
    const { session, drive, tick } = await connect('usb');
    const on = encodeDrive(input({ on: true }));
    const off = encodeDrive(input());
    await askModels(session)(modelsRequest.clear(WALK_SLOT), 1500);
    await drive(off);
    expect(await drive(on)).toMatchObject({ bus_user: BusUser.FREE, state: DuckState.STOPPED, last_stop: 10 });
    await drive(off);
    expect(await drive(on)).toMatchObject({ state: DuckState.STOPPED, last_stop: 10 });
    await installModel(askModels(session), WALK_SLOT, makeModelFile(PRESETS.walk), { sleep: async (ms) => void tick(ms) });
    await drive(off);
    expect(await drive(on)).toMatchObject({ bus_user: BusUser.THIS_DRIVES, state: DuckState.STANDING_UP });
  });

  test('动作照那个位置的模型的参数做：摔倒以后的、空着的位置按了不做；要回中的摇杆推着不做；按住的开着一直做，松开 1 秒后接着走', async () => {
    const { drive, hold } = await connect('usb');
    const on = encodeDrive(input({ on: true }));
    const press = (slot: number, forward = 0) => encodeDrive(input({ on: true, action: slot, forward }));
    await drive(encodeDrive(input()));
    await drive(on);
    await hold(4100, on); // 站起 3 秒，再走 1 秒
    expect(await drive(press(3))).toMatchObject({ state: DuckState.WALKING }); // 位置 3 是起身：摔倒以后才做
    await drive(on);
    expect(await drive(press(6))).toMatchObject({ state: DuckState.WALKING }); // 空着
    await drive(on);
    expect(await drive(press(2, 0.6))).toMatchObject({ state: DuckState.WALKING }); // 前滚翻要摇杆回中
    await drive(on);
    expect(await drive(press(2))).toMatchObject({ state: DuckState.ACTING, action_slot: 2 });
    await hold(5000, on); // 前滚翻 250 拍
    expect(await drive(on)).toMatchObject({ state: DuckState.WALKING });
    await hold(1000, on); // 接着走了 1 秒，开关才又算数
    // 坐站（按住）：开着一直坐着
    expect(await drive(press(4))).toMatchObject({ state: DuckState.ACTING, action_slot: 4 });
    await hold(6000, press(4));
    expect(await drive(press(4))).toMatchObject({ state: DuckState.ACTING, action_slot: 4 });
    await hold(500, on);
    expect(await drive(on)).toMatchObject({ state: DuckState.ACTING });
    await hold(600, on);
    expect(await drive(on)).toMatchObject({ state: DuckState.WALKING, action_slot: 0 });
  });

  test('遥控器让它走着（演示的 &walk）：网页的内容不管用，回复说遥控器在控制；松力以后网页才能让它站起', async () => {
    const { drive, read, session } = await connect('ble', true);
    await drive(encodeDrive(input()));
    expect(await drive(encodeDrive(input({ on: true })))).toMatchObject({ bus_user: BusUser.REMOTE, state: DuckState.WALKING });
    await session.stop();
    // 上位机发来松力：不管哪个口都是 8
    expect(await read()).toMatchObject({ bus_user: BusUser.FREE, state: DuckState.STOPPED, last_stop: 8 });
    await drive(encodeDrive(input()));
    expect(await drive(encodeDrive(input({ on: true })))).toMatchObject({ bus_user: BusUser.THIS_DRIVES, state: DuckState.STANDING_UP });
  });

  test('坏请求回 BAD_REQUEST：标志位、位置、摇杆是 VALUE，长度是 LENGTH', async () => {
    const { session } = await connect('usb');
    await expect(session.request(Op.DRIVE, Uint8Array.of(0x80, 0, 0, 0, 0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(session.request(Op.DRIVE, Uint8Array.of(0, 15, 0, 0, 0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(session.request(Op.DRIVE, Uint8Array.of(0, 0, 101, 0, 0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    // 上一版的 4 字节和固件一样不收
    await expect(session.request(Op.DRIVE, Uint8Array.of(0, 0, 0, 0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    // 不带数据的 DRIVE 以前是"只看谁在控制"，当前为长度不对：看谁在控制读 STATUS
    await expect(session.request(Op.DRIVE)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
  });
});

describe('控制页的循环', () => {
  test('一直发 DRIVE，回复就是 STATUS：不另外读 STATUS，每份回复交给全局；点站起、走、坐下（按住的位置 4）、啄地（位置 1）、松力，结束以后回到站起关', async () => {
    const published: DuckStatus[] = [];
    const { duck, session, tick, now } = await connect('ble', false, (s) => published.push(s));
    const statuses = () => duck.received.get(Op.STATUS) ?? 0;
    const drives = () => duck.received.get(Op.DRIVE) ?? 0;
    stopLoop = startDriving(session, 1, { now, sleep: async () => { tick(100); await flush(); } });
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 200 && !ok(); i++) {
        await flush();
      }
      expect(ok()).toBe(true);
    };
    await until(() => useDrive.getState().reply !== null);
    const reads = statuses();
    standUp(now());
    await until(() => useDrive.getState().reply?.state === DuckState.STANDING_UP);
    expect(useDrive.getState().intent.driving).toBe(true);
    // 走起来 1 秒以后动作才算数（循环每次过 100 ms）
    const walkedFor = async (ms: number) => {
      const n = drives();
      await until(() => drives() > n + ms / 100);
    };
    await until(() => useDrive.getState().reply?.state === DuckState.WALKING);
    await walkedFor(1100);
    toggleHoldAction(4);
    await until(() => useDrive.getState().reply?.state === DuckState.ACTING);
    expect(useDrive.getState().reply?.action_slot).toBe(4);
    toggleHoldAction(4);
    await until(() => useDrive.getState().reply?.state === DuckState.WALKING);
    await walkedFor(1100);
    pressAction(1, now());
    await until(() => useDrive.getState().reply?.state === DuckState.ACTING);
    expect(useDrive.getState().reply?.action_slot).toBe(1);
    // 回复是 STATUS：这条连接在当遥控器，倾斜、关节都在里面；循环一次 STATUS 都没另外读，最新的一份也交给了全局
    expect(useDrive.getState().reply).toMatchObject({ version: 1, bus_user: BusUser.THIS_DRIVES });
    expect(statuses()).toBe(reads);
    expect(published.at(-1)).toEqual(useDrive.getState().reply);
    expect(drives()).toBeGreaterThan(40);
    setPad({ forward: 1 });
    await goLimp(session);
    // 松力以后网页发站起关，状态马上从"已停止"回到"待命"，和固件一样；停止原因 8（上位机发来松力）
    await until(() => useDrive.getState().reply?.last_stop === 8);
    expect(useDrive.getState().reply?.bus_user).toBe(BusUser.FREE);
    expect(useDrive.getState().intent).toEqual(IDLE_INTENT);
    stopLoop();
    stopLoop = null;
    const stopped = statuses();
    await until(() => statuses() > stopped); // 停了以后会话接着读 STATUS
    expect(duck.forbiddenSeen).toBe(0);
  });
});

describe('板子回失败时的循环', () => {
  /** 一条假连接：DRIVE 总是回这个失败，别的不回答 */
  const refusing = (error: unknown) => ({
    request: (opcode: number) => (opcode === Op.DRIVE ? Promise.reject(error) : new Promise<Uint8Array>(() => {})),
    stop: async () => new Uint8Array(),
    pausePolling: async () => () => {},
    publishStatus: () => {},
    timing: { driveEveryMs: 100 }, // 循环每一圈都要等一下（等的函数换成不真等的）
  });
  const settle = async (ok: () => boolean) => {
    for (let i = 0; i < 50 && !ok(); i++) {
      await flush();
    }
    expect(ok()).toBe(true);
  };

  test('另一个连接正在当遥控器（NOT_NOW / DRIVEN_ELSEWHERE）：不算出错，显示"别处在控制"，自己的开关回到关', async () => {
    stopLoop = startDriving(refusing(new ReplyError(Reply.NOT_NOW, Why.DRIVEN_ELSEWHERE)) as never, 1, { sleep: () => flush() });
    await settle(() => useDrive.getState().busy);
    expect(useDrive.getState()).toMatchObject({ busy: true, reply: null, error: null, intent: IDLE_INTENT });
  });

  test('板子回了别的失败：记下哪一类、原因，页面按原因说', async () => {
    stopLoop = startDriving(refusing(new ReplyError(Reply.FAILED, Why.INTERNAL)) as never, 1, { sleep: () => flush() });
    await settle(() => useDrive.getState().error !== null);
    expect(useDrive.getState()).toMatchObject({ busy: false, error: { reason: { status: Reply.FAILED, why: Why.INTERNAL } } });
  });
});

describe('安全', () => {
  // 开发文档的「通信协议」一章用 Op.DRIVE 编一帧例子显示在页面上，不发
  test('DRIVE 只有控制模块发（命令表、开发文档里的例子除外）', () => {
    const SRC = fileURLToPath(new URL('../../src', import.meta.url));
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
      });
    const using = files(SRC)
      .filter((path) => new RegExp(`\\bOp\\.DRIVE\\b|\\bDRIVE\\b\\s*[:=]\\s*${Op.DRIVE}\\b`).test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path))
      .filter((path) => !path.startsWith('modules/drive/'));
    expect(using.sort()).toEqual(['modules/developerDocs/hostProtocol.ts', 'protocol/commands.ts']);
  });
});

describe('站起前检查', () => {
  const ids = JOINTS.map((j) => j.id);
  // 都是 1000..3000 的窗口，32 是 0..3220（−103 … +180°）
  const windows = Object.fromEntries(ids.map((id) => [id, id === 32 ? { goal_min_raw: 0, goal_max_raw: 3220 } : { goal_min_raw: 1000, goal_max_raw: 3000 }]));
  const facts = (over: Partial<StandFacts> = {}, at: Record<number, number> = {}): StandFacts => ({
    ready: true, tilt_deg: 3, ids, windows, getupReady: false,
    position: ids.map((id) => at[id] ?? 2048), ...over,
  });
  const keys = (f: StandFacts) => standChecks(f).map((c) => `${c.level}:${c.key}${c.ids ? `:${c.ids.join(',')}` : ''}`);

  test('正着站、关节都在限位里：两条都是好的', () => {
    expect(keys(facts())).toEqual(['ok:check.tiltOk', 'ok:check.jointsOk']);
  });

  test('躺着（72°）：没有起身模型就站不起来，有自动起身只是提醒', () => {
    expect(keys(facts({ tilt_deg: 72.4 }))[0]).toBe('block:check.tilt');
    expect(standChecks(facts({ tilt_deg: 72.4 }))[0]!.deg).toBe(72.4);
    expect(keys(facts({ tilt_deg: 72.4, getupReady: true }))[0]).toBe('warn:check.tiltGetup');
    expect(keys(facts({ tilt_deg: 25 }))[0]).toBe('ok:check.tiltOk');
    expect(keys(facts({ tilt_deg: null }))[0]).toBe('warn:check.noTilt');
  });

  test('关节：普通的远出 60 格拒绝、60 格以内提醒；髋俯仰、头偏航出了限位只提醒，说法不一样', () => {
    expect(keys(facts({}, { 23: 3061, 13: 940, 22: 3500, 12: 900, 32: 3400 }))).toEqual([
      'ok:check.tiltOk', 'block:check.far:23', 'warn:check.hipOut:22,12', 'warn:check.yawOut:32', 'warn:check.near:13',
    ]);
    // 32 读数是负的（过了 +180°）也算出限位；0 当没读到
    expect(keys(facts({}, { 32: -300 }))).toContain('warn:check.yawOut:32');
    expect(keys(facts({}, { 32: 0 }))).toContain('ok:check.jointsOk');
  });

  test('没准备好、没标定、没读数', () => {
    expect(keys(facts({ ready: false }))[0]).toBe('block:check.notReady');
    expect(keys(facts({ windows: null }))).toEqual(['ok:check.tiltOk', 'warn:check.noCalibration']);
    expect(keys(facts({ position: ids.map(() => 0) }))).toEqual(['ok:check.tiltOk', 'warn:check.noJoints']);
  });
});
