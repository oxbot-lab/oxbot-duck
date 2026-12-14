// 在地面站连上过真的主控板，拔了线以后装配教程也能直接打开：连上时记下主控编号的哈希（和教程自己验证时写的同一份）。
// 演示的模拟板子不算。

import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { DEMO_INFO, FakeDuck } from '../../src/sim/fakeDuck';
import { autoConnectUsb, connectBle, connectDemo, disconnect } from '../../src/store/connect';
import { useDuck } from '../../src/store/duck';
import { hasDeviceHash, isBlankSerial } from '../../src/store/tutorialAccess';
import { DUCK_BLE } from '../../src/transport/webBluetooth';
import { FakeSerialPort } from '../modules/fakeFc';

const stored = new Map<string, string>();
let plugged: object[] = [];
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
});
vi.stubGlobal('navigator', { serial: { getPorts: async () => plugged } });

afterEach(async () => {
  await disconnect({ byUser: false });
  stored.clear();
  plugged = [];
});
afterAll(() => vi.unstubAllGlobals());

test('USB 连上真的主控板：记下解锁装配教程的哈希，拔线后还在', async () => {
  expect(hasDeviceHash()).toBe(false);
  plugged = [new FakeSerialPort(new FakeDuck({ port: 'usb', latency: 'instant' }))];
  await autoConnectUsb();
  expect(useDuck.getState().phase).toBe('online');
  await vi.waitFor(() => expect(hasDeviceHash()).toBe(true));
  const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(DEMO_INFO.serial))).toString('hex');
  expect(stored.get('oxduck.a1')).toBe(expected);

  await disconnect({ byUser: false });
  expect(hasDeviceHash()).toBe(true);
});

/** 假的蓝牙机器鸭：Web Bluetooth 的 GATT 设备，透传（ABF1 写、ABF2 通知）后面接一只模拟板子 */
function bluetoothDuck() {
  const duck = new FakeDuck({ port: 'ble', latency: 'instant' });
  const rx = Object.assign(new EventTarget(), { startNotifications: async () => rx, value: new DataView(new ArrayBuffer(0)) });
  const tx = { properties: { writeWithoutResponse: true }, writeValueWithoutResponse: (bytes: Uint8Array) => duck.write(new Uint8Array(bytes)) };
  const getCharacteristic = async (uuid: string) => {
    if (uuid === DUCK_BLE.write) return tx;
    if (uuid === DUCK_BLE.notify) return rx;
    throw new DOMException('No Characteristics matching UUID found in Service.', 'NotFoundError');
  };
  const gatt = {
    connect: async () => {
      await duck.start({
        data: (chunk) => {
          rx.value = new DataView(Uint8Array.from(chunk).buffer);
          rx.dispatchEvent(new Event('characteristicvaluechanged'));
        },
        closed: () => {},
      });
      return { getPrimaryService: async () => ({ getCharacteristic }) };
    },
    disconnect: () => void duck.close(),
  };
  return Object.assign(new EventTarget(), { name: 'Oxbot Duck', gatt });
}

test('蓝牙连上真的主控板：一样解锁装配教程', async () => {
  vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => bluetoothDuck() } });
  await connectBle('filtered');
  expect(useDuck.getState()).toMatchObject({ phase: 'online', port: 'ble', simulated: false });
  await vi.waitFor(() => expect(hasDeviceHash()).toBe(true));
  await disconnect({ byUser: false });
  expect(hasDeviceHash()).toBe(true);
  vi.stubGlobal('navigator', { serial: { getPorts: async () => plugged } });
});

test('演示的模拟板子不解锁装配教程', async () => {
  await connectDemo('usb');
  expect(useDuck.getState().phase).toBe('online');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(hasDeviceHash()).toBe(false);
});

test('没烧编号（全 0、全 F）的板子不能用来解锁', () => {
  expect(isBlankSerial('0'.repeat(24))).toBe(true);
  expect(isBlankSerial('F'.repeat(24))).toBe(true);
  expect(isBlankSerial(DEMO_INFO.serial)).toBe(false);
});
