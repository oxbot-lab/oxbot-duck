import { describe, expect, test } from 'vitest';
import type { DeviceFacts } from '../../src/capabilities/capabilities';
import { actionBlocker, pageBlocker, portBlocker } from '../../src/capabilities/capabilities';
import { MODULES } from '../../src/app/pages';
import { auxPortRule } from '../../src/modules/auxPort/rule';
import { calibrationRule } from '../../src/modules/calibration/rule';
import { driveRule } from '../../src/modules/drive/rule';
import { firmwareRule } from '../../src/modules/firmware/rule';
import { modelsRule } from '../../src/modules/models/rule';
import { receiverRule, rxBindRule, switchesRule } from '../../src/modules/receiver/rule';
import { servoSetupRule } from '../../src/modules/servoSetup/rule';
import { servosRule } from '../../src/modules/overview/rule';
import { soundRule } from '../../src/modules/sound/rule';
import { Op } from '../../src/protocol/commands';
import type { DuckInfo } from '../../src/protocol/info';
import type { DuckStatus } from '../../src/protocol/status';
import { BusUser } from '../../src/protocol/status';

const status = (over: Partial<DuckStatus> = {}) => ({ state: 1, bus_user: BusUser.FREE, ...over }) as DuckStatus;
/** duck-onboard 当前固件的命令表，GPS 插座设成语音板：1–21 都有 */
const TABLE: Readonly<Record<number, number>> = {
  1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 1, 11: 1, 12: 1, 13: 1, 14: 1, 15: 1, 16: 1, 17: 1, 18: 1, 19: 1, 20: 1, 21: 1,
};
const info = (commands: Readonly<Record<number, number>> = TABLE): DuckInfo =>
  ({ info_version: 1, firmware: '0.1.0-dev', commit: 'bb0d6f16', dirty: false, serial: '00112233445566778899AABB', board: 'flow-aio45', reset_flags: 0x14, commands });
const without = (...opcodes: number[]) => info(Object.fromEntries(Object.entries(TABLE).filter(([n]) => !opcodes.includes(Number(n)))));
const facts = (over: Partial<DeviceFacts> = {}): DeviceFacts => ({ port: 'usb', status: status(), info: info(), ...over });

describe('能做什么', () => {
  test('更新固件 USB 和蓝牙都能（蓝牙上由板上蓝牙芯片写），只在松力时', () => {
    expect(pageBlocker(firmwareRule, facts({ port: 'ble' }))).toBeNull();
    expect(pageBlocker(firmwareRule, facts())).toBeNull();
    expect(actionBlocker(firmwareRule, facts({ port: 'ble', status: status({ state: 3 }) }))).toBe('notLimp');
  });

  test('标定、对频、读舵机、声音、换模型、换开关、舵机设置、GPS 插座、控制蓝牙也能用', () => {
    for (const feature of [calibrationRule, rxBindRule, servosRule, soundRule, receiverRule, modelsRule, switchesRule, servoSetupRule, auxPortRule, driveRule]) {
      expect(pageBlocker(feature, facts({ port: 'ble' }))).toBeNull();
    }
  });

  test('INFO 还没读到：正在检查', () => {
    expect(pageBlocker(calibrationRule, facts({ info: null }))).toBe('checking');
    expect(pageBlocker(firmwareRule, facts({ info: null }))).toBe('checking');
    expect(pageBlocker(calibrationRule, facts({ status: null }))).toBe('checking');
  });

  test('命令表里没有的命令：板子现在没有这个功能', () => {
    // GPS 插座设成开发板或不用：没有 SOUND
    expect(pageBlocker(soundRule, facts({ info: without(Op.SOUND) }))).toBe('firmware');
    expect(pageBlocker(calibrationRule, facts({ info: without(Op.SOUND) }))).toBeNull();
    // 没有接收机的板子：对频没有，看遥控通道照样有
    expect(pageBlocker(rxBindRule, facts({ info: without(Op.RX_BIND) }))).toBe('firmware');
    expect(pageBlocker(receiverRule, facts({ info: without(Op.RX_BIND) }))).toBeNull();
    expect(pageBlocker(auxPortRule, facts({ info: without(Op.AUX_PORT) }))).toBe('firmware');
    expect(pageBlocker(driveRule, facts({ info: without(Op.DRIVE) }))).toBe('firmware');
    expect(actionBlocker(auxPortRule, facts({ status: status({ state: 3 }) }))).toBe('notLimp');
    expect(actionBlocker(auxPortRule, facts())).toBeNull();
  });

  test('命令的版本不够：也是没有这个功能；版本更高的照样能用', () => {
    // 第一个版本发出去以前所有命令都是 1，哪条规则都不要更高的；发布以后一条规则要版本 2 时：
    expect(calibrationRule.minVersion).toBeUndefined();
    const needsTwo = { ...calibrationRule, minVersion: 2 };
    expect(pageBlocker(needsTwo, facts({ info: info({ ...TABLE, [Op.CALIBRATE]: 1 }) }))).toBe('firmware');
    expect(pageBlocker(needsTwo, facts({ info: info({ ...TABLE, [Op.CALIBRATE]: 3 }) }))).toBeNull();
    // 以后的固件表更长、多了命令：认识的照用
    expect(pageBlocker(driveRule, facts({ info: info({ ...TABLE, [Op.DRIVE]: 5, 22: 1, 40: 2 }) }))).toBeNull();
  });

  test('每个模块的规则：命令在这一版固件的命令表里，表齐全时没有一页锁着', () => {
    for (const m of MODULES) {
      if (m.rule) {
        expect(TABLE[m.rule.opcode], m.id).toBeGreaterThanOrEqual(m.rule.minVersion ?? 1);
      }
      if (m.rule && !m.rule.usbOnly) {
        expect(pageBlocker(m.rule, facts()), m.id).toBeNull();
      }
    }
  });

  test('上着力时页面能看，动作不能做', () => {
    for (const state of [2, 3, 5, 6, 7, 8, 9, 10]) {
      const f = facts({ status: status({ state }) });
      expect(pageBlocker(calibrationRule, f)).toBeNull();
      expect(actionBlocker(calibrationRule, f), `state ${state}`).toBe('notLimp');
      expect(actionBlocker(servosRule, f)).toBe('notLimp');
      expect(actionBlocker(soundRule, f)).toBeNull();
    }
    for (const state of [0, 1, 4]) {
      expect(actionBlocker(calibrationRule, facts({ status: status({ state }) })), `state ${state}`).toBeNull();
    }
    // 松着力，但另一条连接拿着舵机的租约（STATUS 的"谁在用舵机"）：动作锁住，说清是别人占着；自己的租约不锁
    expect(actionBlocker(servosRule, facts({ status: status({ bus_user: BusUser.OTHER_LEASE }) }))).toBe('leased');
    expect(actionBlocker(calibrationRule, facts({ status: status({ bus_user: BusUser.OTHER_LEASE }) }))).toBe('leased');
    expect(actionBlocker(soundRule, facts({ status: status({ bus_user: BusUser.OTHER_LEASE }) }))).toBeNull();
    expect(actionBlocker(servoSetupRule, facts({ status: status({ bus_user: BusUser.THIS_LEASE }) }))).toBeNull();
  });
});

test('portBlocker 只看连接方式，不看固件和松力', () => {
  // 更新固件：蓝牙上由板上蓝牙芯片写
  expect(portBlocker(firmwareRule, 'ble')).toBeNull();
  expect(portBlocker(firmwareRule, 'usb')).toBeNull();
  expect(portBlocker(servoSetupRule, 'ble')).toBeNull();
  const usbOnly = { ...firmwareRule, usbOnly: true };
  expect(portBlocker(usbOnly, 'ble')).toBe('port');
  expect(portBlocker(usbOnly, 'usb')).toBeNull();
});
