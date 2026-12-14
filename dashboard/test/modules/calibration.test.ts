// 标定模块：CALIBRATE 的请求格式、模拟板子按规则走"采样 → 预览 → 保存"，和页面背后的流程（flow.ts 的 CalibrationFlow）。

import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { CalibrationFlow } from '../../src/modules/calibration/flow';
import { CalKind, calibrateRequest, CalRead, todayYmd } from '../../src/modules/calibration/protocol';
import { ProgressState as SampleState } from '../../src/protocol/progress';
import { askCalibrate } from '../../src/modules/calibration/queries';
import { createCalibrationSim } from '../../src/modules/calibration/sim';
import { strings } from '../../src/modules/calibration/strings';
import { Reply, Why } from '../../src/protocol/commands';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import { flush } from '../helpers';

describe('CALIBRATE 的请求', () => {
  test('CALIBRATE 各子命令的长度和 docs/protocol.md 一样（含子命令字节）', () => {
    expect(calibrateRequest.read(3)).toHaveLength(2);
    expect(calibrateRequest.sampleJoints(0x7fff, 1)).toHaveLength(4);
    expect(calibrateRequest.imuLevel()).toHaveLength(1);
    expect(calibrateRequest.imuNose()).toHaveLength(1);
    expect(calibrateRequest.save(3, 20261116)).toHaveLength(6);
    expect(calibrateRequest.reset(3)).toHaveLength(2);
    expect(calibrateRequest.cancel()).toHaveLength(1);
  });

  test('CALIBRATE 的字段按小端排', () => {
    expect([...calibrateRequest.sampleJoints(0x03ff, 1)]).toEqual([1, 0xff, 0x03, 1]);
    // 20261116 = 0x013528FC
    expect([...calibrateRequest.save(3, 20261116)]).toEqual([5, 3, 0xfc, 0x28, 0x35, 0x01]);
  });

  test('保存日期是本地的 YYYYMMDD', () => {
    expect(todayYmd(new Date(2026, 10, 16, 23, 59))).toBe(20261116);
    expect(todayYmd(new Date(2027, 0, 2))).toBe(20270102);
  });
});

const sessions: DuckSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

async function connect(port: Port, walking = false) {
  let now = 0;
  let jointTables = 0;
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: createCalibrationSim() });
  const listener: SessionListener = { status: () => {}, calibration: () => (jointTables += 1), rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  const session = new DuckSession(duck, listener);
  sessions.push(session);
  await session.start();
  await flush();
  const ask = (payload: Uint8Array) => askCalibrate(session, payload);
  const tick = (ms: number) => (now += ms);
  /** 页面背后的流程：等待用板子的时钟，sleep(250) 就是让板子过 250 ms */
  const flow = () =>
    new CalibrationFlow({
      ask,
      jointTableChanged: () => session.refreshCalibration(),
      pollEveryMs: session.timing.pollEveryMs,
      sleep: async (ms) => void tick(ms),
      today: () => 20261117,
    });
  return { duck, session, ask, tick, flow, jointTables: () => jointTables };
}

describe('模拟板子的标定', () => {
  test('标定一遍：关节采样 → 预览 → 保存，立即生效', async () => {
    const { ask, tick, duck } = await connect('ble');
    const before = await ask(calibrateRequest.read(CalRead.ACTIVE));
    expect(before.header.joints_source).toBe(0);

    await ask(calibrateRequest.sampleJoints(0x03ff, 0));
    expect((await ask(calibrateRequest.read(CalRead.REPORT))).header.progress.state).toBe(SampleState.RUNNING);
    // 采样中不能再开始一次
    await expect(ask(calibrateRequest.imuLevel())).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.SAMPLING });

    tick(1000);
    const done = await ask(calibrateRequest.read(CalRead.REPORT));
    expect(done.header.progress.state).toBe(SampleState.DONE);
    expect(done.header.preview_kinds & CalKind.JOINTS).toBeTruthy();
    expect(done.report?.joints.filter((j) => j.flags & 1)).toHaveLength(10);

    // 预览里没有 IMU，保存 IMU 回失败（BAD_REQUEST / NO_PREVIEW）、什么都不改
    await expect(ask(calibrateRequest.save(CalKind.IMU, 20261116))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.ORDER });
    expect((await ask(calibrateRequest.read(CalRead.ACTIVE))).header).toMatchObject({ version: 1, joints_source: 0, imu_source: 0 });
    const saved = await ask(calibrateRequest.save(CalKind.JOINTS, 20261116));
    expect(saved.header).toMatchObject({ joints_source: 1, storage: 1, stored_joints: 0x03ff });
    // 进度还是这次采样的：关节，完成，用了 950 ms
    expect(saved.header.progress).toEqual({ state: SampleState.DONE, why: 0, which: 1, done: 950, total: 950 });

    const reset = await ask(calibrateRequest.reset(CalKind.JOINTS));
    expect(reset.header).toMatchObject({ joints_source: 0 });
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('IMU 两步都采好才算出安装角；以前的站姿零点（子命令 4、种类位 4）板子不认', async () => {
    const { ask, tick } = await connect('usb');
    await ask(calibrateRequest.imuLevel());
    tick(10_000);
    let r = await ask(calibrateRequest.read(CalRead.REPORT));
    expect([r.header.imu_poses, r.report?.compute_state]).toEqual([1, 0]);
    await ask(calibrateRequest.imuNose());
    tick(10_000);
    r = await ask(calibrateRequest.read(CalRead.REPORT));
    expect([r.header.imu_poses, r.report?.compute_state, r.header.preview_kinds & CalKind.IMU]).toEqual([3, 1, CalKind.IMU]);

    const preview = await ask(calibrateRequest.read(CalRead.PREVIEW));
    expect(preview.block?.kinds).toBe(CalKind.IMU);
    await expect(ask(Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0, 0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    await expect(ask(calibrateRequest.save(4, 20261125))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(ask(calibrateRequest.reset(7))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.VALUE });
    await expect(ask(Uint8Array.of(0))).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
  });

  test('上着力时不能开始标定：回 NOT_NOW / WALKING', async () => {
    const { ask } = await connect('ble', true);
    await expect(ask(calibrateRequest.sampleJoints(0x7fff, 0))).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
  });

  test('采样后来没成的原因是原因表里的编号：采到一半上了力（CAPTURE_TORQUE）、取消（CANCELLED）', async () => {
    const { ask, tick, duck } = await connect('usb');
    await ask(calibrateRequest.imuLevel());
    duck.setSwitch(true);
    tick(100);
    const torque = await ask(calibrateRequest.read(CalRead.REPORT));
    expect([torque.header.progress.state, torque.header.progress.why]).toEqual([SampleState.FAILED, Why.CAPTURE_TORQUE]);
    duck.setSwitch(false);
    await ask(calibrateRequest.imuLevel());
    const cancelled = await ask(calibrateRequest.cancel());
    expect([cancelled.header.progress.state, cancelled.header.progress.why]).toEqual([SampleState.FAILED, Why.CANCELLED]);
  });

});

describe('标定的流程（页面背后）', () => {
  test('打开：读现在用的、默认的、上次的结果和预览', async () => {
    const { flow } = await connect('usb');
    const f = flow();
    await f.start();
    const s = f.store.getState();
    expect(s.active?.header.joints_source).toBe(0);
    expect(s.defaults?.block?.joints).toHaveLength(15);
    expect(s.report?.header.progress.state).toBe(SampleState.NONE);
    expect(s.preview).not.toBeNull();
    expect(s.message).toBeNull();
  });

  test('关节采样 → 轮询到采完 → 预览 → 保存：正在用的变成板上保存的，核心重读关节表', async () => {
    const { flow, jointTables } = await connect('ble');
    const f = flow();
    await f.start();
    await f.startJoints(0x03ff, 0);
    expect(f.store.getState().latest?.header.progress.state).toBe(SampleState.RUNNING);
    await f.sampling();
    const done = f.store.getState();
    expect(done.report?.header.progress.state).toBe(SampleState.DONE);
    expect(done.latest!.header.preview_kinds & CalKind.JOINTS).toBeTruthy();
    expect(done.preview!.block!.kinds & CalKind.JOINTS).toBeTruthy();

    const before = jointTables();
    await f.save(CalKind.JOINTS);
    const saved = f.store.getState();
    expect(saved.message).toEqual({ tone: 'ok', key: 'cal.save.done' });
    expect(saved.active?.header).toMatchObject({ joints_source: 1, stored_joints: 0x03ff });
    expect(saved.working).toBe(false);
    expect(jointTables()).toBe(before + 1);

    await f.reset(CalKind.JOINTS);
    expect(f.store.getState().message).toEqual({ tone: 'ok', key: 'cal.reset.done' });
    expect(f.store.getState().active?.header.joints_source).toBe(0);
  });

  test('预览里没有的种类保存不了：说明原因，不改正在用的', async () => {
    const { flow } = await connect('usb');
    const f = flow();
    await f.start();
    await f.save(CalKind.IMU);
    expect(f.store.getState().message).toEqual({ tone: 'error', key: 'cal.save.failed', reason: { status: Reply.BAD_REQUEST, why: Why.ORDER } });
    expect(f.store.getState().working).toBe(false);
    expect(f.store.getState().active?.header.imu_source).toBe(0);
  });

  test('上着力时开始采样：板子回 NOT_NOW / WALKING，按原因提示（先松力）', async () => {
    const { flow } = await connect('ble', true);
    const f = flow();
    await f.start();
    await f.startJoints(0x7fff, 0);
    expect(f.store.getState().message).toEqual({ tone: 'warn', key: 'cal.refused', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(f.store.getState().working).toBe(false);
  });

  test('上着力时保存：没存上，按原因提示，正在用的不变', async () => {
    const { flow, duck } = await connect('usb');
    const f = flow();
    await f.start();
    await f.startJoints(0x03ff, 0);
    await f.sampling();
    duck.setSwitch(true);
    await f.save(CalKind.JOINTS);
    expect(f.store.getState().message).toEqual({ tone: 'warn', key: 'cal.save.failed', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    duck.setSwitch(false);
    await f.save(CalKind.JOINTS);
    expect(f.store.getState().message).toEqual({ tone: 'ok', key: 'cal.save.done' });
  });

  test('采样没成：提示里的原因是板子记下的那个（采到一半取消）', async () => {
    const { flow, ask } = await connect('usb');
    const f = flow();
    await f.start();
    await f.startImu('level');
    await ask(calibrateRequest.cancel());
    await f.sampling();
    expect(f.store.getState().message).toEqual({ tone: 'error', key: 'cal.failed', reason: { status: Reply.FAILED, why: Why.CANCELLED } });
  });

  test('离开页面再回来：板上还在采样就接着轮询到采完', async () => {
    const { flow } = await connect('usb');
    const first = flow();
    await first.start();
    await first.startImu('level');
    first.dispose();
    const again = flow();
    await again.start();
    await again.sampling();
    expect(again.store.getState().report?.header.progress.state).toBe(SampleState.DONE);
    expect(again.store.getState().report?.header.imu_poses).toBe(1);
  });

  test('流程里用到的提示都有词条', () => {
    for (const key of ['cal.refused', 'cal.error', 'cal.failed', 'cal.save.done', 'cal.save.failed', 'cal.reset.done'] as const) {
      expect(key in strings.zh, key).toBe(true);
    }
  });
});
