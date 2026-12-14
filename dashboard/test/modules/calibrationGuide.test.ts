// 引导标定：三维模型的关节（哪个零件跟哪个关节、位姿怎么算）、页面上的判断（四步的进度、IMU 采样没通过怎么说、整机检查），
// 和"把现在的位置设为零点"对着模拟板子走一遍。

import { afterEach, describe, expect, test } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { CalibrationFlow } from '../../src/modules/calibration/flow';
import { JOINT_DEFS, poseSegments, rotate, segmentOf } from '../../src/modules/calibration/kinematics';
import { demoMotion, demoMotionSeconds, firstOpenStage, imuFailure, LiveTracker, mountEulerDeg, stageStatus, stepStatus, tiltOf } from '../../src/modules/calibration/logic';
import type { CalHeader, CalReport, ImuStep } from '../../src/modules/calibration/protocol';
import { CalKind } from '../../src/modules/calibration/protocol';
import { askCalibrate } from '../../src/modules/calibration/queries';
import { createCalibrationSim } from '../../src/modules/calibration/sim';
import type { CenterNote, GuideTarget } from '../../src/modules/calibration/store';
import { markBracketed, redoImu, redoZero, setZeroHere, startImuStep, useGuide, viewOf } from '../../src/modules/calibration/store';
import { strings } from '../../src/modules/calibration/strings';
import { Why } from '../../src/protocol/commands';
import { JOINTS } from '../../src/protocol/joints';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { flush } from '../helpers';

const IDS = JOINTS.map((j) => j.id);

describe('三维模型的关节', () => {
  test('十五个关节和协议里的编号一样，上一级都在表里', () => {
    expect(JOINT_DEFS.map((j) => j.id).sort()).toEqual([...IDS].sort());
    for (const joint of JOINT_DEFS) {
      expect(joint.parent === 0 || JOINT_DEFS.some((j) => j.id === joint.parent)).toBe(true);
    }
  });

  test('每个关节正角度往哪边转：照固件用的机器人模型的转轴（和这里的轴同向是 1，反向是 -1）', () => {
    // 机器人模型里十四个关节的转轴（机身坐标系，零点姿势）：只看它和这里的 axis 同向还是反向
    const modelAxis: Record<number, [number, number, number]> = {
      20: [0, 0, -1], 21: [1, 0, 0], 22: [0, 1, 0], 23: [0, -1, 0], 24: [0, 1, 0],
      10: [0, 0, -1], 11: [1, 0, 0], 12: [0, -1, 0], 13: [0, 1, 0], 14: [0, -1, 0],
      30: [0, -1, 0], 31: [0, 1, 0], 32: [0, 0, 1], 33: [-1, 0, 0],
    };
    for (const joint of JOINT_DEFS.filter((j) => j.id !== 34)) {
      const m = modelAxis[joint.id]!;
      const dot = m[0] * joint.axis[0] + m[1] * joint.axis[1] + m[2] * joint.axis[2];
      expect(Math.sign(dot), `joint ${joint.id}`).toBe(joint.dir);
    }
  });

  test('零件挂在对的关节上', () => {
    const leg = (id: string) => segmentOf(id, 'legs');
    const head = (id: string) => segmentOf(id, 'head');
    // 髋偏航舵机和它外圈的轴承装在机身里
    expect([leg('rightUpperYawServo'), leg('leftYawBearingOuter')]).toEqual([0, 0]);
    expect([leg('RightHipYawSeat'), leg('rightRollServo')]).toEqual([10, 10]);
    expect(leg('RightHipFrame')).toBe(11);
    expect([leg('LeftPlate'), leg('leftKneeServo')]).toEqual([22, 22]);
    expect([leg('RightShank'), leg('rightAnkleServo')]).toEqual([13, 13]);
    expect([leg('LeftFoot'), leg('leftSolePT2_1')]).toEqual([24, 24]);
    expect([head('head/Servo30'), head('head/Part44'), head('head/Part43'), head('head/Part03'), head('head/Part40')]).toEqual([30, 31, 32, 33, 34]);
    expect([segmentOf('HipBase', 'body'), segmentOf('aux/StanceStand', 'props')]).toEqual([0, 0]);
  });

  test('全 0 就是装好的姿势；关节绕自己的轴心转，带着下一级一起动', () => {
    for (const pose of poseSegments({}).values()) {
      expect(pose.q.w).toBeCloseTo(1);
      expect(pose.t).toEqual([0, 0, 0]);
    }
    const at = (pose: { q: Parameters<typeof rotate>[0]; t: readonly number[] }, p: readonly [number, number, number]) => rotate(pose.q, p).map((v, i) => v + pose.t[i]!);
    const ankle = JOINT_DEFS.find((j) => j.id === 14)!;
    const knee = JOINT_DEFS.find((j) => j.id === 13)!;
    at(poseSegments({ 14: 90 }).get(14)!, ankle.pivot).forEach((v, i) => expect(v).toBeCloseTo(ankle.pivot[i]!));
    // 弯膝：膝的轴心不动，踝的轴心跟着走
    const bent = poseSegments({ 13: 30 });
    at(bent.get(13)!, knee.pivot).forEach((v, i) => expect(v).toBeCloseTo(knee.pivot[i]!));
    const a = at(bent.get(14)!, ankle.pivot);
    expect(Math.hypot(a[0]! - ankle.pivot[0], a[2]! - ankle.pivot[2])).toBeGreaterThan(15);
  });
});

const step = (over: Partial<ImuStep>): ImuStep => ({ samples: 1001, state: 1, result: 0, accel_g: [0.012, 0.002, 0.977], gyro_dps: [-0.37, -0.27, -0.24], accel_std_g: 0.0023, gyro_std_dps: 0.057, max_angle_deg: 1.6, ...over });
const report = (nose: Partial<ImuStep>, over: Partial<CalReport> = {}): CalReport => ({
  joints_state: 0, joints_result: 0, joints_pose: 0, joints_mask: 0, joints: [], level: step({}), nose: step(nose),
  compute_state: 0, compute_result: 0, nose_angle_deg: 0, gyro_diff_dps: 0, ...over,
});
/** 把词条里的 {名字} 换成数，和页面显示的一样 */
const fill = (lang: 'zh' | 'en', key: keyof typeof strings.zh, vars: Record<string, string | number> = {}) =>
  strings[lang][key].replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name]));

describe('IMU 采样没通过：量到多少、门槛多少、怎么办', () => {
  test('垫着的时候在晃（ROTATING）', () => {
    const fail = imuFailure('nose', report({ state: 2, result: Why.ROTATING, accel_g: [-0.21, -0.219, 0.931], accel_std_g: 0.0041, gyro_std_dps: 0.504, max_angle_deg: 0.76 }))!;
    const text = fill('zh', fail.what.key, fail.what.vars);
    expect(fail.what.key).toBe('imuFail.120.rocking');
    expect(text).toContain('0.50');
    expect(text).toContain('0.3');
    expect(text).toContain('0.06');
    expect(fail.fix).toContain('fix.jigSeated');
  });

  test('采样中动了（BODY_MOVED）', () => {
    const fail = imuFailure('nose', report({ state: 2, result: Why.BODY_MOVED, accel_std_g: 0.0495, gyro_std_dps: 5.5, max_angle_deg: 24.67 }))!;
    const text = fill('en', fail.what.key, fail.what.vars);
    expect(text).toContain('24.7°');
    expect(text).toContain('0.050 g');
    expect(fail.tail).toBe('imuFail.119.both');
  });

  test('低头角度不对（TILT）说清楚往哪边改', () => {
    const fail = imuFailure('nose', report({ state: 2, result: Why.TILT }, { compute_state: 2, compute_result: Why.TILT, nose_angle_deg: 6.2 }))!;
    expect(fail.what.key).toBe('imuFail.121.low');
    expect(fill('zh', fail.what.key, fail.what.vars)).toContain('6°');
    expect(fail.fix[0]).toBe('fix.raise');
  });

  test('没失败就不说话；每个要用的词条中英文都有', () => {
    expect(imuFailure('level', report({}))).toBeNull();
    expect(imuFailure('nose', undefined)).toBeNull();
    // IMU 两步会遇到的每个原因（原因表里的编号），再加一个这一页不认识的
    const reasons = [Why.CAPTURE_TORQUE, Why.IMU_UNUSABLE, Why.IMU_TOO_FEW, Why.NOT_GRAVITY, Why.BODY_MOVED, Why.ROTATING, Why.TILT, Why.GYRO_DIFFERS, Why.BAD_ROTATION, Why.CANCELLED];
    for (const code of [...reasons, 99]) {
      const fail = imuFailure('level', report({}, { level: step({ state: 2, result: code }) }))!;
      expect(fail.what.key.startsWith('imuFail.other'), `${code}`).toBe(code === 99);
      for (const key of [fail.what.key, ...(fail.tail ? [fail.tail] : []), ...fail.fix]) {
        expect(strings.zh[key], key).toBeTruthy();
        expect(strings.en[key], key).toBeTruthy();
      }
    }
  });

  test('安装矩阵是单位矩阵时三个角都是 0', () => {
    expect(mountEulerDeg([1, 0, 0, 0, 1, 0, 0, 0, 1]).map((v) => Math.abs(v))).toEqual([0, 0, 0]);
  });
});

const header = (over: Partial<CalHeader>): CalHeader => ({
  version: 1, progress: { state: 0, why: 0, which: 0, done: 0, total: 0 }, storage: 0, joints_source: 0, imu_source: 0, preview_kinds: 0,
  imu_poses: 0, sample_count: 0, stored_joints: 0, ...over,
});

describe('四步各自做到哪了', () => {
  const fresh = { saved: 0, ignorePoses: 0, checked: false };

  test('什么都没做：从设零点开始', () => {
    const status = stepStatus(header({}), fresh);
    expect(status).toEqual({ zero: 'todo', level: 'todo', nose: 'todo', check: 'todo' });
    // 顶上的四步：安装支架板子看不出来，没点过"装好了"就从它开始
    expect(stageStatus(status, false)).toEqual({ bracket: 'todo', servo: 'todo', imu: 'todo', test: 'todo' });
    expect(firstOpenStage(stageStatus(status, false))).toBe('bracket');
    expect(firstOpenStage(stageStatus(status, true))).toBe('servo');
  });

  test('板上以前保存过：标成"板上已有"，直接到整机检查', () => {
    const status = stepStatus(header({ joints_source: 1, imu_source: 1 }), fresh);
    expect(status).toEqual({ zero: 'stored', level: 'stored', nose: 'stored', check: 'todo' });
    expect(stageStatus(status, false)).toEqual({ bracket: 'stored', servo: 'stored', imu: 'stored', test: 'todo' });
    expect(firstOpenStage(stageStatus(status, false))).toBe('test');
  });

  test('这次设了零点、放平采好了：停在低头', () => {
    const status = stepStatus(header({ joints_source: 1, imu_poses: 1 }), { ...fresh, saved: CalKind.JOINTS });
    expect(status).toEqual({ zero: 'done', level: 'done', nose: 'todo', check: 'todo' });
    // 放平采好了、低头还没采：标定 IMU 这一步还没做完
    expect(stageStatus(status, false)).toEqual({ bracket: 'done', servo: 'done', imu: 'todo', test: 'todo' });
    expect(firstOpenStage(stageStatus(status, false))).toBe('imu');
  });

  test('重新标定 IMU：板上保存的和以前采的都先不算', () => {
    const status = stepStatus(header({ imu_source: 1, imu_poses: 3 }), { ...fresh, ignorePoses: 3 });
    expect([status.level, status.nose]).toEqual(['todo', 'todo']);
  });
});

describe('整机检查', () => {
  test('重力方向 → 前倾和侧倾', () => {
    expect(tiltOf([0, 0, -1])).toEqual({ tilt: 0, pitch: 0, roll: 0 });
    const nose = tiltOf([Math.sin(Math.PI / 6), 0, -Math.cos(Math.PI / 6)]);
    expect([nose.tilt, nose.pitch, nose.roll].map((v) => Math.round(v))).toEqual([30, 30, 0]);
  });

  test('十五个关节都动过 10° 以上、也倾过 20° 才算通过', () => {
    const tracker = new LiveTracker(IDS);
    const still = Object.fromEntries(IDS.map((id) => [id, 0]));
    let view = tracker.feed({ now_ms: 0, grav: [0, 0, -1], gyro_rad: [0, 0, 0], deg: still });
    expect([view.moved, view.tilted, view.passed]).toEqual([[], false, false]);
    // 只动 9°：不算
    view = tracker.feed({ now_ms: 100, grav: [0, 0, -1], gyro_rad: [0, 0, 0], deg: { ...still, 20: 9 } });
    expect(view.moved).toEqual([]);
    view = tracker.feed({ now_ms: 200, grav: [0, 0, -1], gyro_rad: [0, 0, 0], deg: Object.fromEntries(IDS.map((id) => [id, -12])) });
    expect([view.moved.length, view.passed]).toEqual([15, false]);
    view = tracker.feed({ now_ms: 300, grav: [0.4, 0, -0.9165], gyro_rad: [0, 0, 0], deg: still });
    expect([view.tilted, view.passed]).toEqual([true, true]);
  });

  test('转向是绕竖直方向的角速度累加出来的，放平静止以后回正', () => {
    const tracker = new LiveTracker(IDS);
    // 站平时机身的"上"是 +z：绕它每秒转 0.5 rad，转 1 秒
    for (let ms = 0; ms <= 1000; ms += 100) {
      tracker.feed({ now_ms: ms, grav: [0, 0, -1], gyro_rad: [0, 0, 0.5], deg: null });
    }
    expect(tracker.heading).toBeCloseTo((0.5 * 180) / Math.PI, 0);
    for (let ms = 1100; ms <= 8000; ms += 100) {
      tracker.feed({ now_ms: ms, grav: [0, 0, -1], gyro_rad: [0, 0, 0], deg: null });
    }
    expect(Math.abs(tracker.heading)).toBeLessThan(1);
  });

  test('没有 IMU 数据、没有关节表时不出错，也不算通过', () => {
    const view = new LiveTracker(IDS).feed({ now_ms: 0, grav: null, gyro_rad: [0, 0, 0], deg: null });
    expect([view.grav, view.tilt, view.deg, view.passed]).toEqual([null, null, null, false]);
  });

  test('演示的那段动作放完，检查通过', () => {
    const tracker = new LiveTracker(IDS);
    let passed = false;
    for (let t = 0; t <= demoMotionSeconds(IDS); t += 0.05) {
      passed = tracker.feed(demoMotion(IDS, t)).passed;
    }
    expect(passed).toBe(true);
  });
});

const sessions: DuckSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
  useGuide.setState({ sessionId: null });
});

async function connect() {
  let now = 0;
  const duck = new FakeDuck({ port: 'usb', latency: 'instant', clock: () => now, handlers: createCalibrationSim() });
  const listener: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  const session = new DuckSession(duck, listener);
  sessions.push(session);
  await session.start();
  await flush();
  const flow = new CalibrationFlow({
    ask: (payload) => askCalibrate(session, payload),
    jointTableChanged: () => session.refreshCalibration(),
    pollEveryMs: session.timing.pollEveryMs,
    // 等待用板子的时钟：sleep(250) 就是让板子过 250 ms
    sleep: async (ms) => void (now += ms),
    today: () => 20261124,
  });
  await flow.start();
  return { flow, tick: (ms: number) => (now += ms) };
}

describe('把现在的位置设为零点', () => {
  test('回中 → 采样 → 保存，一次做完', async () => {
    const { flow } = await connect();
    const target = { sessionId: 7, flow };
    const seen: string[] = [];
    const unsubscribe = useGuide.subscribe((s) => seen.push(s.zero.phase));
    await setZeroHere(target, async (onProgress) => {
      onProgress(1, 2);
      onProgress(2, 2);
      return null;
    });
    unsubscribe();
    const guide = viewOf(useGuide.getState(), 7);
    expect(guide.zero).toMatchObject({ phase: 'idle', done: true, note: null });
    expect(guide.saved & CalKind.JOINTS).toBeTruthy();
    expect(flow.store.getState().latest?.header.joints_source).toBe(1);
    for (const phase of ['centering', 'writing', 'sampling', 'saving', 'idle']) {
      expect(seen).toContain(phase);
    }
    // 换了连接，看到的是空的
    expect(viewOf(useGuide.getState(), 8).saved).toBe(0);
    flow.dispose();
  });

  test('回中没做成：不采样、不保存，把提示留给页面', async () => {
    const { flow } = await connect();
    await setZeroHere({ sessionId: 7, flow }, async () => ({ tone: 'error', key: 'problem.moved', vars: { ids: '13' } }));
    const guide = viewOf(useGuide.getState(), 7);
    expect(guide.zero).toMatchObject({ phase: 'idle', done: false, note: { key: 'problem.moved' } });
    expect(guide.saved).toBe(0);
    expect(flow.store.getState().latest?.header.joints_source).toBe(0);
    flow.dispose();
  });

  test('这次连接改不了舵机偏移：只采样、保存', async () => {
    const { flow } = await connect();
    await setZeroHere({ sessionId: 7, flow }, null);
    expect(viewOf(useGuide.getState(), 7).zero.done).toBe(true);
    flow.dispose();
  });

  test('IMU 两步都采好就自动保存：只采了放平不保存，低头采完板上就是存储的了', async () => {
    const { flow } = await connect();
    const target = { sessionId: 7, flow };
    await startImuStep(target, 'level');
    expect(viewOf(useGuide.getState(), 7).saved & CalKind.IMU).toBe(0);
    expect(flow.store.getState().latest?.header.imu_source).toBe(0);
    await startImuStep(target, 'nose');
    expect(viewOf(useGuide.getState(), 7).saved & CalKind.IMU).toBe(CalKind.IMU);
    expect(flow.store.getState().latest?.header).toMatchObject({ imu_source: 1, storage: 1 });
    expect(flow.store.getState().message).toMatchObject({ key: 'cal.save.done' });
    // 重新标定：放平重采了、低头还没重采，不保存
    await redoImu(target);
    await startImuStep(target, 'level');
    expect(viewOf(useGuide.getState(), 7).saved & CalKind.IMU).toBe(0);
    await startImuStep(target, 'nose');
    expect(viewOf(useGuide.getState(), 7).saved & CalKind.IMU).toBe(CalKind.IMU);
    flow.dispose();
  });

  test('重新设零点、重新标定 IMU：这次的结果不算数，整机检查也要重做', async () => {
    const { flow } = await connect();
    const target = { sessionId: 7, flow };
    await setZeroHere(target, null);
    useGuide.setState({ ...useGuide.getState(), checked: true, saved: CalKind.JOINTS | CalKind.IMU });
    await redoImu(target);
    expect(viewOf(useGuide.getState(), 7)).toMatchObject({ ignorePoses: 3, saved: CalKind.JOINTS, checked: false });
    await startImuStep(target, 'level');
    expect(viewOf(useGuide.getState(), 7).ignorePoses).toBe(2);
    redoZero(7);
    expect(viewOf(useGuide.getState(), 7)).toMatchObject({ saved: 0, zero: { done: false } });
    flow.dispose();
  });
});

test('设零点做到一半换了连接：旧连接上迟到的结果不写进新连接的进度', async () => {
  let finishCenter = (_note: CenterNote | null) => {};
  const center = () => new Promise<CenterNote | null>((resolve) => (finishCenter = resolve));
  // 回中报了问题就不采样：这一步用不到标定流程
  const old: GuideTarget = { sessionId: 7001, flow: null as unknown as GuideTarget['flow'] };
  const running = setZeroHere(old, center);
  expect(viewOf(useGuide.getState(), 7001).zero.phase).toBe('centering');
  // 新连接上点了"装好了"
  markBracketed(7002);
  finishCenter({ tone: 'error', key: 'reply.busError' });
  await running;
  expect(useGuide.getState().sessionId).toBe(7002);
  expect(viewOf(useGuide.getState(), 7002)).toMatchObject({ bracketed: true, zero: { phase: 'idle', note: null } });
});
