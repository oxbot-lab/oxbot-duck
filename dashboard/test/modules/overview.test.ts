// 概览模块里读舵机的那一块：SERVO_INFO 的打包和解码互为反函数（解码本身和 Python 对过答案，见 test/protocol/realBoard.test.ts），
// 模拟板子松力时回读数、上着力时回 NOT_NOW / WALKING，连续读的节奏按端点。

import { afterEach, describe, expect, test } from 'vitest';
import type { DuckInfo } from '../../src/protocol/info';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { allSilent, BODY_PARTS, byPart, jointRaw, overLimit, readProblem, shortJointName, summarize } from '../../src/modules/overview/logic';
import type { ServoReading } from '../../src/modules/overview/protocol';
import { decodeServoFault, decodeServoInfo, resetCause, ServoResult } from '../../src/modules/overview/protocol';
import type { JointCalibration } from '../../src/protocol/calibration';
import { ClosedError, ReplyError } from '../../src/protocol/errors';
import { readServos } from '../../src/modules/overview/queries';
import { createServosSim, encodeServoInfo } from '../../src/modules/overview/sim';
import { strings } from '../../src/modules/overview/strings';
import { JOINTS } from '../../src/protocol/joints';
import { Reply, Why } from '../../src/protocol/commands';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { Port } from '../../src/transport/transport';
import { bytesOf, fixture, flush } from '../helpers';

test('BUS_DIAGNOSTICS 末尾：最近一次读不到舵机时的电池，和 servo_bridge.py 解出来的一样', () => {
  const onboard = fixture<{ bus_diagnostics: { bytes: string; decoded: { servo_fault: unknown } }[] }>('duck-onboard-vectors.json');
  expect(onboard.bus_diagnostics).toHaveLength(3);
  for (const v of onboard.bus_diagnostics) {
    expect(decodeServoFault(bytesOf(v))).toEqual(v.decoded.servo_fault);
  }
  // 没失败过、那时没读数，三种都有
  expect(onboard.bus_diagnostics.map((v) => v.decoded.servo_fault === null)).toEqual([false, true, false]);
  const old = bytesOf(onboard.bus_diagnostics[0]!);
  expect(() => decodeServoFault(Uint8Array.of(6, ...old.subarray(1)))).toThrow(/BUS_DIAGNOSTICS/);
  expect(() => decodeServoFault(old.subarray(0, 71))).toThrow(/BUS_DIAGNOSTICS/);
});

test('SERVO_INFO：位置和速度是符号加数值，负载第 10 位是方向', () => {
  const rows = decodeServoInfo(encodeServoInfo([
    { id: 10, result: 0, position: -5, speed: -300, loadPermille: -250, voltageDv: 83, temperatureC: 36, status: 0x20, currentRaw: 513 },
    { id: 11, result: 1, position: 0, speed: 0, loadPermille: 0, voltageDv: 0, temperatureC: 0, status: 0, currentRaw: 0 },
  ]));
  expect(rows[0]).toMatchObject({ id: 10, result: 0, position: -5, speed: -300, load_percent: -25, voltage_v: 8.3, temperature_c: 36, status: 0x20, current_raw: 513 });
  expect(rows[1]).toEqual({ id: 11, result: 1 });
});

const sessions: DuckSession[] = [];
const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

async function connect(port: Port, walking = false) {
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => 0, handlers: createServosSim() });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  return { session };
}

test('模拟板子松力时回 15 个舵机，按总线顺序；蓝牙口也能读', async () => {
  const { session } = await connect('ble');
  const rows = await readServos(session);
  expect(rows.map((r) => r.id)).toEqual(JOINTS.map((j) => j.id));
  expect(rows.every((r) => r.result === ServoResult.OK)).toBe(true);
});

test('走路时读舵机回 NOT_NOW / WALKING', async () => {
  const { session } = await connect('usb', true);
  await expect(readServos(session)).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
});

test('舵机的结果都有文字', () => {
  for (let n = 0; n <= 3; n++) {
    expect(`servoResult.${n}` in strings.zh).toBe(true);
  }
});

describe('页面上的判断（logic.ts）', () => {
  const ok = (id: number, more: Partial<ServoReading> = {}): ServoReading =>
    ({ id, result: ServoResult.OK, position: 2048, voltage_v: 12, temperature_c: 30, status: 0, ...more }) as ServoReading;
  const silent = (id: number): ServoReading => ({ id, result: ServoResult.BUS_ERROR });

  test('十五个关节分成左腿、右腿、头，每个关节正好在一部分里，部分里照编号排', () => {
    const groups = byPart(JOINTS.map((joint) => ({ joint })));
    expect(groups.map((g) => g.part)).toEqual(['leftLeg', 'rightLeg', 'head']);
    expect(groups.map((g) => g.rows.map((r) => r.joint.id))).toEqual([
      [20, 21, 22, 23, 24],
      [10, 11, 12, 13, 14],
      [30, 31, 32, 33, 34],
    ]);
    expect(BODY_PARTS.flatMap((p) => p.ids).sort()).toEqual(JOINTS.map((j) => j.id).sort());
    // 腿上的短名都有词条，头上的用原来的名字
    for (const joint of JOINTS) {
      const short = shortJointName(joint.name);
      if (short !== joint.name) {
        expect(`jointShort.${short}` in strings.zh).toBe(true);
      }
    }
    expect(shortJointName('left_hip_pitch')).toBe('hip_pitch');
    expect(shortJointName('neck_pitch')).toBe('neck_pitch');
  });

  test('读失败的提示：板子回的失败按原因说、别的错；正在重读、连接断了不提示', () => {
    expect(readProblem(new ReplyError(Reply.NOT_NOW, Why.WALKING), false)).toEqual({ key: 'servos.refused', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(readProblem(new ReplyError(Reply.NOT_NOW, Why.LEASED), false)).toEqual({ key: 'servos.refused', reason: { status: Reply.NOT_NOW, why: Why.LEASED } });
    expect(readProblem(new ReplyError(Reply.NOT_NOW, Why.WALKING), true)).toBeNull();
    expect(readProblem(new Error('x'), false)).toEqual({ key: 'servos.failed', failure: { detail: 'x' } });
    expect(readProblem(new Error('x'), true)).toBeNull();
    expect(readProblem(new ClosedError(), false)).toBeNull();
    expect(readProblem(null, false)).toBeNull();
  });

  test('一个都没读到才提示没上电；还没读过不提示', () => {
    expect(allSilent([silent(1), silent(2)])).toBe(true);
    expect(allSilent([silent(1), ok(2)])).toBe(false);
    expect(allSilent([])).toBe(false);
    expect(allSilent(null)).toBe(false);
  });

  test('汇总只算读到的；一个都没读到是 null', () => {
    expect(summarize([ok(1, { voltage_v: 11.5 }), ok(2, { temperature_c: 52, status: 0x20 }), silent(3)])).toEqual({
      answered: 2,
      total: 3,
      voltMin: 11.5,
      voltMax: 12,
      hottest: 52,
      alarms: 1,
    });
    expect(summarize([silent(1)])).toBeNull();
  });

  test('超出限位：位置在标定窗口外面才算；没有读数、没有标定不算', () => {
    const cal = { goal_min_raw: 1000, goal_max_raw: 3000 } as JointCalibration;
    expect(overLimit(999, cal)).toBe(true);
    expect(overLimit(3001, cal)).toBe(true);
    expect(overLimit(1000, cal)).toBe(false);
    expect(overLimit(3000, cal)).toBe(false);
    expect(overLimit(0, cal)).toBe(false);
    expect(overLimit(null, cal)).toBe(false);
    expect(overLimit(999, undefined)).toBe(false);
  });

  test('关节的位置：STATUS 里有就用它，是 0 就用读舵机读到的，都没有是空', () => {
    expect(jointRaw(2100, ok(1, { position: 2050 }))).toBe(2100);
    expect(jointRaw(0, ok(1, { position: 2050 }))).toBe(2050);
    expect(jointRaw(0, silent(1))).toBeNull();
    expect(jointRaw(undefined, undefined)).toBeNull();
  });
});

describe('开机原因（INFO 偏移 3）', () => {
  test('取最具体的那一位', () => {
    expect(resetCause(0x24)).toBe('watchdog'); // 看门狗复位也带着复位脚
    expect(resetCause(0x1c)).toBe('software'); // 刷完固件：以前的固件不清，几样都在
    expect(resetCause(0x0c)).toBe('power');
    expect(resetCause(0x04)).toBe('pin');
    expect(resetCause(0)).toBe('none');
  });

  test('开机原因从 INFO 读（模拟板子是上电开机，0x0c）；配置器不发 BUS_DIAGNOSTICS', async () => {
    let info: DuckInfo | null = null;
    const duck = new FakeDuck({ port: 'usb', latency: 'instant', clock: () => 0, handlers: createServosSim() });
    const session = new DuckSession(duck, { ...quiet, info: (i) => (info = i) });
    sessions.push(session);
    await session.start();
    await flush();
    expect(info).toMatchObject({ reset_flags: 0x0c });
    expect(resetCause(info!.reset_flags)).toBe('power');
    expect(duck.received.get(6) ?? 0).toBe(0);
  });
});
