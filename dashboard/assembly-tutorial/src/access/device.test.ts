import { afterEach, expect, test, vi } from 'vitest';
import { concat } from '../../../src/protocol/bytes';
import { Op, Reply, replyOpcode } from '../../../src/protocol/commands';
import { ProtocolError } from '../../../src/protocol/errors';
import { encodeFrame, FrameDecoder } from '../../../src/protocol/frame';
import { encodeInfo } from '../../../src/sim/encode';
import { DUCK_BLE, NotADuckError } from '../../../src/transport/webBluetooth';
import { readDeviceSerial } from './device';

const serial = '0123456789ABCDEF01234567';
const infoFor = (id: string) => encodeInfo({
  serial: id, firmware: '1.0.0', commit: '', dirty: false, board: 'TEST', reset_flags: 0, commands: {},
});

function devices(info = infoFor(serial)) {
  const reply = vi.fn((bytes: Uint8Array) => {
    const [request] = new FrameDecoder().feed(bytes);
    expect(request.opcode).toBe(Op.INFO);
    return encodeFrame(replyOpcode(request.opcode), request.seq, concat(Uint8Array.of(Reply.OK), info));
  });
  // USB 以字节流返回主控回复，蓝牙通过透传特征的通知返回。
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const usb = {
    open: vi.fn(), close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({ start(controller) { input = controller; } }),
    writable: new WritableStream<Uint8Array>({ write(bytes) { input.enqueue(reply(bytes)); } }),
  };
  const rx = Object.assign(new EventTarget(), {
    startNotifications: vi.fn(), value: new DataView(new ArrayBuffer(0)),
  });
  const tx = {
    properties: { writeWithoutResponse: true },
    writeValueWithoutResponse(bytes: Uint8Array) {
      rx.value = new DataView(Uint8Array.from(reply(bytes)).buffer);
      rx.dispatchEvent(new Event('characteristicvaluechanged'));
    },
  };
  const getCharacteristic = vi.fn(async (uuid: string) => uuid === DUCK_BLE.write ? tx : rx);
  const gatt = {
    connect: vi.fn(async () => ({ getPrimaryService: async () => ({ getCharacteristic }) })),
    disconnect: vi.fn(),
  };
  const ble = Object.assign(new EventTarget(), { gatt });
  const requestPort = vi.fn(async () => usb);
  const requestDevice = vi.fn(async () => ble);
  vi.stubGlobal('navigator', { serial: { requestPort }, bluetooth: { requestDevice } });
  return { usb, gatt, getCharacteristic, reply, requestPort, requestDevice };
}

afterEach(() => vi.unstubAllGlobals());

test.each(['usb', 'ble'] as const)('%s 验证只向主控读一次 INFO，取得同一序列号并断开', async (port) => {
  const { usb, gatt, reply, requestPort, requestDevice } = devices();
  const reading = readDeviceSerial(port);
  // 选设备必须直接在点击处理期间启动。
  expect(requestPort).toHaveBeenCalledTimes(port === 'usb' ? 1 : 0);
  expect(requestDevice).toHaveBeenCalledTimes(port === 'ble' ? 1 : 0);
  await expect(reading).resolves.toBe(serial);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(usb.close).toHaveBeenCalledTimes(port === 'usb' ? 1 : 0);
  expect(gatt.disconnect).toHaveBeenCalledTimes(port === 'ble' ? 1 : 0);
});

test.each(['0'.repeat(24), 'F'.repeat(24)])('空白主控编号不算验证通过', async (id) => {
  const { usb } = devices(infoFor(id));
  await expect(readDeviceSerial('usb')).rejects.toBeInstanceOf(ProtocolError);
  expect(usb.close).toHaveBeenCalledOnce();
});

test('INFO 不兼容时释放蓝牙连接', async () => {
  const { gatt } = devices(Uint8Array.of(0));
  await expect(readDeviceSerial('ble')).rejects.toBeInstanceOf(ProtocolError);
  expect(gatt.disconnect).toHaveBeenCalledOnce();
});

test('蓝牙选择取消保留浏览器异常，选定的设备缺透传特征则报告设备错误', async () => {
  const { requestDevice, getCharacteristic, gatt } = devices();
  const error = new DOMException('取消', 'NotFoundError');
  requestDevice.mockRejectedValueOnce(error);
  await expect(readDeviceSerial('ble')).rejects.toBe(error);
  expect(gatt.connect).not.toHaveBeenCalled();
  getCharacteristic.mockRejectedValueOnce(new DOMException('无透传特征', 'NotFoundError'));
  await expect(readDeviceSerial('ble')).rejects.toBeInstanceOf(NotADuckError);
  expect(gatt.disconnect).toHaveBeenCalledOnce();
});

test('选择的串口已打开但没有读流时也释放串口', async () => {
  const { usb } = devices();
  Object.defineProperty(usb, 'readable', { value: null });
  await expect(readDeviceSerial('usb')).rejects.toThrow('no streams');
  expect(usb.close).toHaveBeenCalledOnce();
});
