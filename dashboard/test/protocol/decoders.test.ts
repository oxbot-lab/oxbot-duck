import { describe, expect, test } from 'vitest';
import { decodeJointTable } from '../../src/protocol/calibration';
import { Op } from '../../src/protocol/commands';
import { decodeDebug } from '../../src/protocol/debug';
import { commandVersion, decodeInfo } from '../../src/protocol/info';
import { decodeRc } from '../../src/protocol/rc';
import { decodeStatus } from '../../src/protocol/status';
import type { Vector } from '../helpers';
import type { PyCalib } from '../helpers';
import { bytesOf, expectCalibrateLikePython, fixture } from '../helpers';

const onboard = fixture<{ status: Vector[]; debug: Vector[]; rc: Vector[]; info: Vector<{ commands: Record<string, number> }>[]; joint_table: Vector<{ calibrated_on: string; joints: Record<string, Record<string, number>> }>[] }>(
  'duck-onboard-vectors.json',
);

describe('和 duck-onboard 的 Python 工具对答案', () => {
  test('INFO：键和值与 servo_bridge.py decode_info() 一样', () => {
    expect(onboard.info.length).toBe(4);
    for (const v of onboard.info) {
      const got = decodeInfo(bytesOf(v)) as unknown as Record<string, unknown>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(v.decoded).sort());
      for (const [key, want] of Object.entries(v.decoded)) {
        // Python 的 JSON 把命令号写成字符串的键，和这里数字的键是同一个对象
        expect(got[key], key).toEqual(want);
      }
    }
  });

  test('INFO：GPS 插座接开发板时没有 SOUND；以后的固件头更长、表更长，认识的照样解得出', () => {
    const [dev, computer, outsideGit, later] = onboard.info.map((v) => decodeInfo(bytesOf(v)));
    expect([dev!.firmware, dev!.dirty, dev!.commit, dev!.board]).toEqual(['0.1.0-dev', true, 'bb0d6f16', 'flow-aio45']);
    expect([commandVersion(dev!, Op.SOUND), commandVersion(computer!, Op.SOUND)]).toEqual([1, 0]);
    // 偏移 3 是这次开机的复位标志：刷完固件 0x14，看门狗 0x24，上电 0x0c
    expect([dev!.reset_flags, computer!.reset_flags, outsideGit!.reset_flags, later!.reset_flags]).toEqual([0x14, 0x24, 0x0c, 0]);
    expect(computer!.firmware).toBe('1.0.0');
    expect([outsideGit!.commit, outsideGit!.board, outsideGit!.firmware]).toEqual(['', 'another-board15', '2.13.255']);
    // 1–21 都有：编号没有洞
    expect(Array.from({ length: 21 }, (_, k) => commandVersion(dev!, k + 1)).every((version) => version > 0)).toBe(true);
    // 头 48 字节、表 23 格的固件：命令 22 是新的，DRIVE 到了版本 2
    expect(bytesOf(onboard.info[3]!)[1]).toBe(48);
    expect([commandVersion(later!, Op.DRIVE), commandVersion(later!, 22), commandVersion(later!, 23)]).toEqual([2, 1, 0]);
    expect(later!.serial).toMatch(/^[0-9A-F]{24}$/);
  });

  test('INFO：长度不对、版本不认识都报错', () => {
    const v = bytesOf(onboard.info[0]!);
    expect(() => decodeInfo(v.subarray(0, v.length - 1))).toThrow(/shorter/);
    expect(() => decodeInfo(v.subarray(0, 2))).toThrow(/unsupported/);
    expect(() => decodeInfo(Uint8Array.of(2, 40, 0))).toThrow(/unsupported/);
    // 只认版本 1（第一个版本发出去以前所有命令都是 1）：开发期间的旧固件是 6，不认
    expect(onboard.info.every((i) => bytesOf(i)[0] === 1)).toBe(true);
    expect(() => decodeInfo(Uint8Array.of(6, ...v.subarray(1)))).toThrow(/version 6, expected 1/);
    expect(() => decodeInfo(Uint8Array.of(2, ...v.subarray(1)))).toThrow(/unsupported/);
    // 复位标志只用 bit2..7
    expect(() => decodeInfo(Uint8Array.of(1, 40, 22, 0x01, ...v.subarray(4)))).toThrow(/reset flags/);
  });

  test('STATUS：键和值与 onboard.py decode() 一样', () => {
    expect(onboard.status.length).toBeGreaterThan(0);
    for (const v of onboard.status) {
      const got = decodeStatus(bytesOf(v)) as unknown as Record<string, unknown>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(v.decoded).sort());
      for (const [key, want] of Object.entries(v.decoded)) {
        if (key === 'tilt_deg' && want !== null) {
          expect(Math.abs((got.tilt_deg as number) - (want as number))).toBeLessThan(1e-9);
        } else {
          expect(got[key], key).toEqual(want);
        }
      }
    }
  });

  test('STATUS 是 102 字节；长度不对、版本不认识时报错；以后末尾多出来的字段不管', () => {
    expect(onboard.status).toHaveLength(2);
    const v = bytesOf(onboard.status[0]!);
    expect(v).toHaveLength(102);
    expect(() => decodeStatus(v.subarray(0, v.length - 1))).toThrow(/bytes/);
    // 版本 0 不认
    expect(() => decodeStatus(Uint8Array.of(0, ...v.subarray(1)))).toThrow(/version/);
    const longer = new Uint8Array(v.length + 8);
    longer.set(v);
    longer[0] = 2;
    expect(decodeStatus(longer)).toEqual({ ...decodeStatus(v), version: 2 });
    // 偏移 5 是在做哪个位置，偏移 6–13 是 15 个位置的模型状态，每个位置半个字节
    const s = decodeStatus(v);
    expect(s.action_slot).toBe(v[5]);
    expect(s.model_status).toHaveLength(15);
    expect(s.model_status.slice(0, 2)).toEqual([v[6]! & 0x0f, v[6]! >> 4]);
    expect(s.model_status[14]).toBe(v[13]! & 0x0f);
    // 没有遥控、没有重力数据的那一条
    expect(decodeStatus(bytesOf(onboard.status[1]!))).toMatchObject({ rc_age_ms: null, tilt_deg: null, battery_mv: null });
    // 偏移 100 是电池电压，mV
    expect(s.battery_mv).toBe(v[100]! | v[101]! << 8);
  });

  test('DEBUG：键和值与 onboard.py decode_debug() 一样', () => {
    expect(onboard.debug).toHaveLength(2);
    for (const v of onboard.debug) {
      expect(bytesOf(v)).toHaveLength(480);
      const got = decodeDebug(bytesOf(v)) as unknown as Record<string, unknown>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(v.decoded).sort());
      for (const [key, want] of Object.entries(v.decoded)) {
        if (key === 'tilt_deg' && want !== null) {
          expect(Math.abs((got.tilt_deg as number) - (want as number))).toBeLessThan(1e-9);
        } else {
          expect(got[key], key).toEqual(want);
        }
      }
    }
    const v = bytesOf(onboard.debug[0]!);
    expect(() => decodeDebug(v.subarray(0, v.length - 1))).toThrow(/DEBUG/);
    expect(() => decodeDebug(Uint8Array.of(2, ...v.subarray(1)))).toThrow(/DEBUG/); // 版本 2 末尾还有动作模型的计数（旧格式）
  });

  test('RC：和 BridgeClient.rc() 一样', () => {
    for (const v of onboard.rc) {
      const got = decodeRc(bytesOf(v)) as unknown as Record<string, unknown>;
      for (const key of Object.keys(got)) {
        expect(got[key], key).toEqual(v.decoded[key]);
      }
    }
  });

  test('关节表（CALIBRATE 的"读正在用的"）：和 BridgeClient.calibration() 一样，全 0 的关节跳过', () => {
    expect(onboard.joint_table).toHaveLength(1);
    for (const v of onboard.joint_table) {
      const got = decodeJointTable(bytesOf(v));
      expect(got.calibrated_on).toBe(v.decoded.calibrated_on);
      expect(Object.keys(got.joints).sort()).toEqual(Object.keys(v.decoded.joints).sort());
      expect(Object.keys(got.joints)).toHaveLength(14);
      for (const [id, want] of Object.entries(v.decoded.joints)) {
        for (const key of ['zero_raw', 'direction_sign', 'goal_min_raw', 'goal_max_raw'] as const) {
          expect(got.joints[Number(id)]![key], `${id} ${key}`).toBe(want[key]);
        }
      }
      const b = bytesOf(v);
      expect(() => decodeJointTable(b.subarray(0, b.length - 1))).toThrow(/CALIBRATE/);
      expect(() => decodeJointTable(Uint8Array.of(2, ...b.subarray(1)))).toThrow(/CALIBRATE/);
    }
  });

  test('CALIBRATE：和 onboard.py decode_calib() 一样', () => {
    for (const v of fixture<Vector<PyCalib>[]>('calibrate-vectors.json')) {
      expectCalibrateLikePython(bytesOf(v), v.decoded);
    }
  });
});
