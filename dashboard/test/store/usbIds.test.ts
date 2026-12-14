// 机器鸭固件的 USB 编号改成雅特力标准的 2E3C:5740，和这块板子出厂的 Betaflight 一样。
// Web Serial 只给 VID/PID，连上以后读第一份 STATUS 才分得出：不是机器鸭的口要很快、说清楚地失败，自动连也不能一直去抢它。
// 以前的 1209:0001 不认了（第一个版本还没发，不兼容旧固件）。

import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { Op } from '../../src/protocol/commands';
import { encodeFrame } from '../../src/protocol/frame';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { autoConnectUsb, connectUsb, disconnect } from '../../src/store/connect';
import { useDuck } from '../../src/store/duck';
import { DUCK_USB_FILTERS, requestDuckSerialPort } from '../../src/transport/webSerial';
import { FakeFcPort, FakeSerialPort } from '../modules/fakeFc';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
/** 连接时发的第一份 STATUS（seq 1） */
/** 连上以后发的第一帧：INFO，seq 1 */
const DUCK_FIRST_FRAME = encodeFrame(Op.INFO, 1);

/** 授权过、插着的串口（假的，按 Web Serial 的样子回答）；选择框里选的；每次弹选择框的参数 */
let plugged: object[] = [];
let picked: object | null = null;
const requested: SerialPortRequestOptions[] = [];
vi.stubGlobal('navigator', {
  serial: {
    getPorts: async () => plugged,
    requestPort: async (options: SerialPortRequestOptions) => {
      requested.push(options);
      if (!picked) {
        throw new DOMException('No port selected.', 'NotFoundError');
      }
      return picked;
    },
  },
});

afterEach(async () => {
  await disconnect({ byUser: false });
  plugged = [];
  picked = null;
});
afterAll(() => vi.unstubAllGlobals());

const duckPort = (info?: SerialPortInfo) => new FakeSerialPort(new FakeDuck({ port: 'usb', latency: 'instant' }), info);

describe('机器鸭的 USB 编号', () => {
  test('选择框和自动连只认 2E3C:5740', async () => {
    expect(DUCK_USB_FILTERS).toEqual([{ usbVendorId: 0x2e3c, usbProductId: 0x5740 }]);
    await requestDuckSerialPort().catch(() => {});
    expect(requested.at(-1)?.filters).toEqual(DUCK_USB_FILTERS);
  });

  test('机器鸭自动连上；以前的编号 1209:0001 不认', async () => {
    plugged = [duckPort()];
    await autoConnectUsb();
    expect(useDuck.getState()).toMatchObject({ phase: 'online', port: 'usb', error: null });
    await disconnect({ byUser: false });
    plugged = [duckPort({ usbVendorId: 0x1209, usbProductId: 0x0001 })];
    await autoConnectUsb();
    expect(useDuck.getState().phase).toBe('idle');
  });

  test('授权过的 Betaflight 板子：自动连一次，很快说清楚不是机器鸭固件，以后不再抢它；拔插以后再试一次', async () => {
    const betaflight = new FakeFcPort();
    plugged = [betaflight];
    const t0 = performance.now();
    await autoConnectUsb();
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'otherFirmware' });
    // 只发了第一帧 INFO（seq 1：里面没有让 Betaflight 进 CLI 的 '#'、让它重启的 'R'），它没进 CLI、没重启
    expect(betaflight.sentFrames().map(hex)).toEqual([hex(DUCK_FIRST_FRAME)]);
    expect([...DUCK_FIRST_FRAME].filter((b) => b === 0x23 || b === 0x52)).toEqual([]);
    expect([betaflight.cliEntered, betaflight.rebooted]).toEqual([false, false]);

    // 插线事件、更新固件后等新固件都会再叫自动连：不再打开它
    for (let i = 0; i < 5; i++) {
      await autoConnectUsb();
    }
    expect(betaflight.opens).toBe(1);
    expect(useDuck.getState().error).toBe('otherFirmware');

    // 旁边插着的机器鸭照样连上
    plugged = [betaflight, duckPort()];
    await autoConnectUsb();
    expect(useDuck.getState().phase).toBe('online');
    await disconnect({ byUser: false });

    // 拔插以后 Chrome 给的是新的串口对象：可能刷过了，再试一次
    const again = new FakeFcPort();
    plugged = [again];
    await autoConnectUsb();
    await autoConnectUsb();
    expect(again.opens).toBe(1);
    expect(useDuck.getState().error).toBe('otherFirmware');
  });

  test('用户在选择框里自己选了它：照样去连，照样说清楚', async () => {
    const betaflight = new FakeFcPort();
    plugged = [betaflight];
    await autoConnectUsb();
    picked = betaflight;
    await connectUsb();
    expect(betaflight.opens).toBe(2);
    expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'otherFirmware' });
  });
});
