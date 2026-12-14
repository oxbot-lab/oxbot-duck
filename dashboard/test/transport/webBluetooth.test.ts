// Web Bluetooth 传输：蓝牙芯片的命令通道（ABF3 写、ABF4 通知）用到时才打开；写按 20 字节分段，
// 和透传（ABF1）排同一个队列、一条请求的几段连着发；断开时两边都知道。用一个假的 GATT 设备测。

import { expect, test } from 'vitest';
import { bluetoothRequestOptions, BT_NAME, DUCK_BLE, NoChipChannelError, WebBluetoothTransport } from '../../src/transport/webBluetooth';

type Listener = (event: { target: unknown }) => void;

function fakeCharacteristic(uuid: string, log: { uuid: string; bytes: number[] }[], props = { writeWithoutResponse: true }) {
  const listeners: Listener[] = [];
  const c = {
    uuid,
    properties: props,
    value: null as DataView | null,
    notifying: false,
    writeValueWithoutResponse: async (v: Uint8Array) => {
      await Promise.resolve();
      log.push({ uuid, bytes: [...v] });
    },
    writeValueWithResponse: async (v: Uint8Array) => {
      log.push({ uuid, bytes: [...v] });
    },
    startNotifications: async () => {
      c.notifying = true;
      return c;
    },
    addEventListener: (_: string, fn: Listener) => listeners.push(fn),
    removeEventListener: (_: string, fn: Listener) => listeners.splice(listeners.indexOf(fn), 1),
    /** 芯片发来一次通知 */
    notify(bytes: number[]) {
      c.value = new DataView(Uint8Array.from(bytes).buffer);
      for (const fn of [...listeners]) {
        fn({ target: c });
      }
    },
  };
  return c;
}

function fakeDevice({ withChip = true, withCompanion = false } = {}) {
  const log: { uuid: string; bytes: number[] }[] = [];
  const looked: string[] = [];
  const chars = new Map(
    [
      DUCK_BLE.write,
      DUCK_BLE.notify,
      ...(withChip ? [DUCK_BLE.chipWrite, DUCK_BLE.chipNotify] : []),
      ...(withCompanion ? [DUCK_BLE.companionRpc] : []),
    ].map((u) => [u, fakeCharacteristic(u, log)]),
  );
  const service = {
    getCharacteristic: async (uuid: string) => {
      looked.push(uuid);
      const c = chars.get(uuid);
      if (!c) {
        throw new DOMException('No Characteristics matching UUID found in Service.', 'NotFoundError');
      }
      return c;
    },
  };
  const deviceListeners: (() => void)[] = [];
  const device = {
    name: 'Oxbot Duck',
    gatt: { connect: async () => ({ getPrimaryService: async () => service }), disconnect: () => {} },
    addEventListener: (_: string, fn: () => void) => deviceListeners.push(fn),
    removeEventListener: (_: string, fn: () => void) => deviceListeners.splice(deviceListeners.indexOf(fn), 1),
    drop: () => [...deviceListeners].forEach((fn) => fn()),
  };
  return { device, chars, log, looked };
}

test('板子断开以后再关：不再断开这个设备（同一块板子可能已经重新连上了）', async () => {
  const { device } = fakeDevice();
  let disconnects = 0;
  device.gatt.disconnect = () => {
    disconnects += 1;
  };
  const old = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  await old.start({ data: () => {}, closed: () => {} });
  device.drop();
  const fresh = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  await fresh.start({ data: () => {}, closed: () => {} });
  await old.close();
  expect(disconnects).toBe(0);
  await fresh.close();
  expect(disconnects).toBe(1);
});

test('芯片通道用到时才打开；写 ABF3 按 20 字节分段；ABF4 的通知原样交出来', async () => {
  const { device, chars, log, looked } = fakeDevice();
  const t = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  await t.start({ data: () => {}, closed: () => {} });
  expect(looked).toEqual([DUCK_BLE.write, DUCK_BLE.notify]);

  const got: number[][] = [];
  await t.chip.open({ data: (c) => got.push([...c]), closed: () => {} });
  expect(looked.slice(2)).toEqual([DUCK_BLE.chipWrite, DUCK_BLE.chipNotify]);
  expect(chars.get(DUCK_BLE.chipNotify)!.notifying).toBe(true);
  await t.chip.open({ data: (c) => got.push([...c]), closed: () => {} });
  expect(looked.length).toBe(4); // 第二次不再找

  await t.chip.write(Uint8Array.from({ length: 45 }, (_, i) => i));
  expect(log.map((w) => [w.uuid, w.bytes.length])).toEqual([
    [DUCK_BLE.chipWrite, 20],
    [DUCK_BLE.chipWrite, 20],
    [DUCK_BLE.chipWrite, 5],
  ]);
  expect(log.flatMap((w) => w.bytes)).toEqual(Array.from({ length: 45 }, (_, i) => i));

  chars.get(DUCK_BLE.chipNotify)!.notify([0x0f, 0x00, 0x0e]);
  chars.get(DUCK_BLE.notify)!.notify([0x4f, 0x58]); // 透传的通知不进芯片通道
  expect(got).toEqual([[0x0f, 0x00, 0x0e]]);
});

test('芯片的请求和透传的写排同一个队列：一条请求的几段中间不夹别的', async () => {
  const { device, log } = fakeDevice();
  const t = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  await t.start({ data: () => {}, closed: () => {} });
  await t.chip.open({ data: () => {}, closed: () => {} });
  await Promise.all([t.chip.write(new Uint8Array(50)), t.write(new Uint8Array(10)), t.chip.write(new Uint8Array(3))]);
  expect(log.map((w) => [w.uuid === DUCK_BLE.chipWrite ? 'abf3' : 'abf1', w.bytes.length])).toEqual([
    ['abf3', 20],
    ['abf3', 20],
    ['abf3', 10],
    ['abf1', 10],
    ['abf3', 3],
  ]);
});

test('芯片上没有 ABF3/ABF4：报 NoChipChannelError，透传照常', async () => {
  const { device, log } = fakeDevice({ withChip: false });
  const t = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  await t.start({ data: () => {}, closed: () => {} });
  await expect(t.chip.open({ data: () => {}, closed: () => {} })).rejects.toBeInstanceOf(NoChipChannelError);
  await expect(t.chip.write(new Uint8Array(1))).rejects.toThrow();
  await t.write(Uint8Array.of(1, 2));
  expect(log.map((w) => w.bytes)).toEqual([[1, 2]]);
});

test('蓝牙断开：芯片通道和透传都收到 closed', async () => {
  const { device } = fakeDevice();
  const t = new WebBluetoothTransport(device as unknown as BluetoothDevice);
  const closed: string[] = [];
  await t.start({ data: () => {}, closed: () => closed.push('duck') });
  await t.chip.open({ data: () => {}, closed: () => closed.push('chip') });
  device.drop();
  expect(closed).toEqual(['chip', 'duck']);
});

test('蓝牙选择框：列 "Oxbot Duck"（机器鸭唯一的名字）和带 ABF0 的', () => {
  const names = (mode: Parameters<typeof bluetoothRequestOptions>[0]) => {
    const options = bluetoothRequestOptions(mode);
    const filters: BluetoothLEScanFilter[] = 'filters' in options ? options.filters : [];
    return filters.map((f) => f.name ?? f.services?.join());
  };
  expect(names('filtered')).toEqual([DUCK_BLE.service, 'Oxbot Duck']);
  expect(BT_NAME).toBe('Oxbot Duck');
  expect(bluetoothRequestOptions('all')).toMatchObject({ acceptAllDevices: true });
  // 按名字筛的设备，要写上 ABF0 才能用它
  for (const mode of ['filtered', 'all'] as const) {
    expect(bluetoothRequestOptions(mode).optionalServices).toEqual([DUCK_BLE.service]);
  }
});

test('RK3566 蓝牙扩展通道（ABF5）：按需探测，支持分片写与跨通知拼包 JSON RPC；主控板蓝牙无 ABF5 时返回 null', async () => {
  const plain = fakeDevice({ withCompanion: false });
  const tPlain = new WebBluetoothTransport(plain.device as unknown as BluetoothDevice);
  await tPlain.start({ data: () => {}, closed: () => {} });
  expect(await tPlain.probeCompanion()).toBeNull();

  const rk = fakeDevice({ withChip: false, withCompanion: true });
  const tRk = new WebBluetoothTransport(rk.device as unknown as BluetoothDevice);
  await tRk.start({ data: () => {}, closed: () => {} });
  const comp = await tRk.probeCompanion();
  expect(comp?.kind).toBe('ble');

  const callPromise = comp!.call<{ ssid: string }>('wifi_status');
  await new Promise((r) => setTimeout(r, 10));
  const written = new TextDecoder().decode(Uint8Array.from(rk.log.flatMap((w) => w.bytes)));
  const parsed = JSON.parse(written.trim()) as { id: number; op: string };
  expect(parsed.op).toBe('wifi_status');

  const replyBytes = Array.from(new TextEncoder().encode(`${JSON.stringify({ id: parsed.id, ok: true, result: { ssid: 'Oxbot-5G' } })}\n`));
  // 模拟分两次 BLE 通知到达
  rk.chars.get(DUCK_BLE.companionRpc)!.notify(replyBytes.slice(0, 18));
  rk.chars.get(DUCK_BLE.companionRpc)!.notify(replyBytes.slice(18));
  await expect(callPromise).resolves.toEqual({ ssid: 'Oxbot-5G' });
});
