import { expect, test } from 'vitest';
import { decodeJointTable } from '../../src/protocol/calibration';
import { decodeDebug } from '../../src/protocol/debug';
import { decodeInfo } from '../../src/protocol/info';
import { decodeRc } from '../../src/protocol/rc';
import { decodeStatus } from '../../src/protocol/status';
import { encodeDebug, encodeInfo, encodeJointTable, encodeRc, encodeStatus } from '../../src/sim/encode';

// 模拟板子的打包和解码互为反函数；解码本身已经和 Python 对过答案（decoders.test.ts）

test('STATUS（版本 9，102 字节）打包再解码，数值不变', () => {
  const status = {
    state: 5, last_stop: 8, ready: true, rc_valid: true, switch_on: true, imu_valid: true,
    stored_calibration: true, calibration_problem: false, bus_user: 5, action_slot: 4,
    model_status: [1, 0, 2, 3, 4, 5, 1, 0, 0, 1, 15, 0, 3, 0, 1],
    position: Array.from({ length: 15 }, (_, i) => 2000 + i), now_ms: 123456, rc_age_ms: null, lost_replies: 3, write_errors: 4,
    cmd: [0.25, 0, -0.5], mouth_deg: 30, grav: [0, 0, -1], gyro_rad: [0, 0.5, 0], battery_mv: 7412,
  };
  const bytes = encodeStatus(status);
  expect(bytes).toHaveLength(102);
  expect(decodeStatus(bytes)).toEqual({ version: 1, ...status, tilt_deg: 0 });
  expect(bytes[3]).toBe(1 | 2 | 4 | 8 | 16); // 标志位排紧了：有板上存储的标定是 bit4
  // 偏移 5 是在做哪个位置；15 个位置的模型状态各占半个字节：位置 2k 在第 6+k 个字节的低 4 位，2k+1 在高 4 位
  expect(bytes[5]).toBe(4);
  expect([...bytes.subarray(6, 14)]).toEqual([0x01, 0x32, 0x54, 0x01, 0x10, 0x0f, 0x03, 0x01]);
});

test('DEBUG（版本 5，480 字节）打包再解码，数值不变', () => {
  const debug = {
    state: 3, last_stop: 8, ready: true, rc_valid: true, switch_on: false, imu_valid: true,
    stored_calibration: false, calibration_problem: true, now_ms: 123456, steps: 1, policy_steps: 2, lost_replies: 3,
    write_errors: 4, rc_age_ms: 17, policy_cycles: 5, policy_cycles_max: 6, selftest_error: 0.5, selftest_cycles: 7,
    model_sha: 'a616a11a', imu_sha: 'ba6f3d5c', joint_calibration_date: 20261113, eopb0: 0xfc, cpu_mhz: 144,
    cmd: [0.25, 0, -0.5], mouth_deg: 30, grav: [0, 0, -1], gyro_rad: [0, 0.5, 0],
    position: Array.from({ length: 15 }, (_, i) => 2000 + i), speed: Array.from({ length: 15 }, (_, i) => -1 - i),
    accel_raw: [1, -2, 3], gyro_raw: [-4, 5, -6], goals: Array.from({ length: 15 }, (_, i) => 100 * i), weights: 2,
    eopb0_result: 1, obs: [...new Array<number>(55).fill(0.25), 0, 0, 0, 0, 0, 0], action: new Array<number>(14).fill(-0.5),
  };
  const bytes = encodeDebug(debug);
  expect(bytes).toHaveLength(480);
  expect(decodeDebug(bytes)).toEqual({ version: 1, ...debug, tilt_deg: 0 });
});

test('INFO 打包再解码，数值不变', () => {
  const info = {
    firmware: '1.2.3-dev', commit: '01234567', dirty: true, serial: '00112233445566778899AABB', board: 'flow-aio45',
    reset_flags: 0x24, commands: { 1: 4, 11: 5, 17: 3, 22: 1 },
  };
  const bytes = encodeInfo(info);
  expect(bytes).toHaveLength(40 + 23);
  expect(decodeInfo(bytes)).toEqual({ info_version: 1, ...info });
  expect(decodeInfo(encodeInfo({ ...info, firmware: '0.1.0', commit: '', dirty: false, reset_flags: 0 }))).toMatchObject({ firmware: '0.1.0', commit: '', dirty: false, reset_flags: 0 });
});

test('RC 打包再解码', () => {
  const rc = decodeRc(encodeRc({ channels: Array.from({ length: 16 }, () => 992), channelsAgeMs: 6, link: [48, 52, 100, 9, 0, 0, 0, 61, 100, 0], linkAgeMs: 90, frames: 10 }));
  expect(rc).toMatchObject({ has_channels: true, has_link: true, uplink_rssi_dbm: [-48, -52], uplink_link_quality: 100, downlink_rssi_dbm: -61, rc_frames: 10 });
  expect(rc.channels_us?.[0]).toBe(1500);
  expect(decodeRc(encodeRc({ channels: null, channelsAgeMs: 0, link: null, linkAgeMs: 0, frames: 0 }))).toMatchObject({ has_channels: false, channels_us: null, link_age_ms: null });
});

test('关节表（CALIBRATE 的"读正在用的"）打包再解码', () => {
  const bytes = encodeJointTable(20261113, [{ id: 10, sign: -1, zero: 2245, lo: 1544, hi: 2607 }]);
  expect(bytes).toHaveLength(21 + 177);
  const cal = decodeJointTable(bytes);
  expect(cal).toEqual({ version: 1, calibrated_on: '20261113', joints: { 10: { zero_raw: 2245, direction_sign: -1, goal_min_raw: 1544, goal_max_raw: 2607 } } });
});
