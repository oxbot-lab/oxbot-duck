// 蓝牙：AIO45 板上蓝牙芯片（ESP32-C2）的透明串口，经 Web Bluetooth（Chrome）。
//
// 实测：手机写 ABF1 的字节原样到 AIO45 的 UART1，
// UART1 发出的字节原样从 ABF2 通知回来；超过约 120 字节的回复会分几个通知到达（200 字节是 120 + 80），
// 拼帧交给 FrameDecoder。服务 ABF0 下还有 ABF3（写）、ABF4（通知）：蓝牙芯片自己的命令，
// 经 chip 通道给经蓝牙更新固件用（modules/firmware）；用到时才去找这两个特征，透传的连接不受影响。
//
// 待核对（README"待核对"）：ABF1 是不是"无应答写"；ABF3 每段能写多长。

import type { ChipChannel, CompanionChannel, Transport, TransportEvents } from './transport';

/** 16 位 UUID 的完整写法。不用 BluetoothUUID.canonicalUUID：没有 Web Bluetooth 的浏览器里它不存在，模块一加载就会出错 */
const uuid16 = (n: number): string => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;

export const DUCK_BLE = {
  service: uuid16(0xabf0),
  /** 手机 → 板子 */
  write: uuid16(0xabf1),
  /** 板子 → 手机 */
  notify: uuid16(0xabf2),
  /** 手机 → 蓝牙芯片自己的命令 */
  chipWrite: uuid16(0xabf3),
  /** 蓝牙芯片自己的回复 */
  chipNotify: uuid16(0xabf4),
  /** RK3566 感知扩展网关 JSON RPC（双向：分片写 + 换行 JSON 通知） */
  companionRpc: uuid16(0xabf5),
} as const;

/**
 * 每次写多少字节。Web Bluetooth 不告诉页面协商到的 MTU，20 是 BLE 4.0 默认 MTU（23）能放下的最大值，任何手机和电脑都行。
 * 大多数请求一次就写完；装模型的 MODELS WRITE 一条约 270 字节（256 字节数据 + 帧），要分十几段。
 *
 * ABF3 也按 20 字节一段写，芯片按请求开头的长度把几段拼起来。
 * Chrome 拿不到 MTU，"无应答写"比 MTU − 3 长时，系统可能截断或者报错，芯片收到的请求就坏了，所以只有 20 是保证能用的。
 * 代价是慢：OTA 一块请求约 512 字节，要写 26 段。没在真板上量过（README"待核对"），能确认 MTU 以后再放大。
 */
const CHUNK = 20;

/** 芯片上没有 ABF3/ABF4（不是 Oxbot Duck 蓝牙固件） */
export class NoChipChannelError extends Error {
  constructor() {
    super('this Bluetooth chip has no ABF3/ABF4 command channel');
    this.name = 'NoChipChannelError';
  }
}

/** 分段写一个特征：特征支持"无应答写"就用它（ABF1、ABF3 都是），否则用"有应答写" */
async function writeInPieces(characteristic: BluetoothRemoteGATTCharacteristic, bytes: Uint8Array): Promise<void> {
  for (let o = 0; o < bytes.length; o += CHUNK) {
    const chunk = bytes.slice(o, o + CHUNK);
    if (characteristic.properties.writeWithoutResponse) {
      await characteristic.writeValueWithoutResponse(chunk);
    } else {
      await characteristic.writeValueWithResponse(chunk);
    }
  }
}

/**
 * 机器鸭的名字：Oxbot Duck 蓝牙固件的广播名，机器鸭只有这一个名字。0.1.1 在 Mac 上扫的：
 * 广播里只有名字，没有服务 UUID、没有厂商数据；连上以后是 ABF0 和 ABF1–ABF4。
 */
export const BT_NAME = 'Oxbot Duck';

/**
 * 弹出蓝牙选择框的选项：
 * - filtered：名字是 "Oxbot Duck"，或者广播里带 ABF0 服务的设备；
 * - all：附近所有蓝牙设备（改过蓝牙名字的芯片用这个），连上以后再检查有没有 ABF0。
 * 按名字筛的设备，要在 optionalServices 里写上 ABF0 才能用它。
 */
export function bluetoothRequestOptions(mode: 'filtered' | 'all'): RequestDeviceOptions {
  switch (mode) {
    case 'filtered':
      return {
        filters: [{ services: [DUCK_BLE.service] }, { name: BT_NAME }],
        optionalServices: [DUCK_BLE.service],
      };
    case 'all':
      return { acceptAllDevices: true, optionalServices: [DUCK_BLE.service] };
  }
}

/** 弹出 Chrome 的蓝牙选择框（选项见 bluetoothRequestOptions） */
export async function requestDuckBluetoothDevice(mode: 'filtered' | 'all'): Promise<BluetoothDevice> {
  return navigator.bluetooth.requestDevice(bluetoothRequestOptions(mode));
}

export class NotADuckError extends Error {
  constructor() {
    super('this Bluetooth device has no ABF0 passthrough service');
    this.name = 'NotADuckError';
  }
}

export class WebBluetoothTransport implements Transport {
  readonly port = 'ble' as const;
  readonly simulated = false;
  private tx: BluetoothRemoteGATTCharacteristic | null = null;
  private rx: BluetoothRemoteGATTCharacteristic | null = null;
  private events: TransportEvents | null = null;
  /** GATT 同一时间只能有一个操作，写入排队（透传和芯片命令共用这一个队列） */
  private writes: Promise<void> = Promise.resolve();
  private ended = false;
  private service: BluetoothRemoteGATTService | null = null;
  private chipTx: BluetoothRemoteGATTCharacteristic | null = null;
  private chipRx: BluetoothRemoteGATTCharacteristic | null = null;
  private chipEvents: TransportEvents | null = null;
  private chipOpening: Promise<void> | null = null;
  private companionChar: BluetoothRemoteGATTCharacteristic | null = null;
  private companionOpening: Promise<CompanionChannel | null> | null = null;
  private companionBuffer = '';
  private companionSeq = 0;
  private readonly companionPending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: ReturnType<typeof setTimeout> }
  >();
  companion: CompanionChannel | null = null;

  /** 蓝牙芯片自己的命令通道（ABF3 写、ABF4 通知） */
  readonly chip: ChipChannel = {
    open: (events) => {
      this.chipEvents = events;
      this.chipOpening ??= this.openChip().catch((error: unknown) => {
        this.chipOpening = null;
        throw error;
      });
      return this.chipOpening;
    },
    write: (bytes) => {
      const tx = this.chipTx;
      return tx ? this.queue(() => writeInPieces(tx, bytes)) : Promise.reject(new Error('bluetooth chip channel is not open'));
    },
  };

  constructor(private readonly device: BluetoothDevice) {}

  get name(): string {
    return this.device.name || '蓝牙';
  }

  async start(events: TransportEvents): Promise<void> {
    this.events = events;
    this.device.addEventListener('gattserverdisconnected', this.onDisconnected);
    try {
      const gatt = this.device.gatt;
      if (!gatt) {
        throw new NotADuckError();
      }
      const server = await gatt.connect();
      let service: BluetoothRemoteGATTService;
      try {
        service = await server.getPrimaryService(DUCK_BLE.service);
      } catch {
        throw new NotADuckError();
      }
      this.tx = await service.getCharacteristic(DUCK_BLE.write);
      this.rx = await service.getCharacteristic(DUCK_BLE.notify);
      this.rx.addEventListener('characteristicvaluechanged', this.onNotify);
      await this.rx.startNotifications();
      this.service = service;
    } catch (error) {
      // start 的失败由调用方处理；清理已注册的通知，不再发一次断开回调。
      this.events = null;
      await this.close();
      throw error;
    }
  }

  write(bytes: Uint8Array): Promise<void> {
    const tx = this.tx;
    if (!tx) {
      return Promise.reject(new Error('bluetooth is not connected'));
    }
    return this.queue(() => writeInPieces(tx, bytes));
  }

  /** 排进 GATT 的队列：前一个操作完了（成功或失败）才开始 */
  private queue<T>(op: () => Promise<T>): Promise<T> {
    const result = this.writes.then(op, op);
    this.writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** 找 ABF3/ABF4、打开 ABF4 的通知。也排进队列：不和透传的写同时做 GATT 操作 */
  private openChip(): Promise<void> {
    const service = this.service;
    if (!service || this.ended) {
      return Promise.reject(new Error('bluetooth is not connected'));
    }
    return this.queue(async () => {
      let tx: BluetoothRemoteGATTCharacteristic;
      let rx: BluetoothRemoteGATTCharacteristic;
      try {
        tx = await service.getCharacteristic(DUCK_BLE.chipWrite);
        rx = await service.getCharacteristic(DUCK_BLE.chipNotify);
      } catch (error) {
        throw error instanceof DOMException && error.name === 'NotFoundError' ? new NoChipChannelError() : error;
      }
      rx.addEventListener('characteristicvaluechanged', this.onChipNotify);
      try {
        await rx.startNotifications();
      } catch (error) {
        rx.removeEventListener('characteristicvaluechanged', this.onChipNotify);
        throw error;
      }
      this.chipTx = tx;
      this.chipRx = rx;
    });
  }

  /**
   * 探测服务 ABF0 下是否有 RK3566 网关的 ABF5 特征：
   * - 有（连的是 RK3566 蓝牙）：打开通知并返回 CompanionChannel；
   * - 没有（连的是主控板自己的蓝牙）：返回 null，不影响透传。
   */
  probeCompanion(): Promise<CompanionChannel | null> {
    this.companionOpening ??= this.openCompanion();
    return this.companionOpening;
  }

  private openCompanion(): Promise<CompanionChannel | null> {
    const service = this.service;
    if (!service || this.ended) {
      return Promise.resolve(null);
    }
    return this.queue(async () => {
      let ch: BluetoothRemoteGATTCharacteristic;
      try {
        ch = await service.getCharacteristic(DUCK_BLE.companionRpc);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') {
          return null;
        }
        return null;
      }
      ch.addEventListener('characteristicvaluechanged', this.onCompanionNotify);
      try {
        await ch.startNotifications();
      } catch {
        ch.removeEventListener('characteristicvaluechanged', this.onCompanionNotify);
        return null;
      }
      this.companionChar = ch;
      const channel: CompanionChannel = {
        kind: 'ble',
        httpBase: null,
        call: <T = unknown>(op: string, params: Record<string, unknown> = {}) => this.callCompanion<T>(op, params),
      };
      this.companion = channel;
      return channel;
    });
  }

  private callCompanion<T>(op: string, params: Record<string, unknown>): Promise<T> {
    const ch = this.companionChar;
    if (!ch || this.ended) {
      return Promise.reject(new Error('bluetooth companion channel is not open'));
    }
    const id = ++this.companionSeq;
    const payload = new TextEncoder().encode(`${JSON.stringify({ id, op, ...params })}\n`);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.companionPending.delete(id);
        reject(new Error(`BLE companion RPC timeout (${op})`));
      }, 30000);
      this.companionPending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.queue(() => writeInPieces(ch, payload)).catch((err: unknown) => {
        const pending = this.companionPending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.companionPending.delete(id);
          pending.reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    // 已经断开了（板子断的）：不再 disconnect。同一个设备可能已经有新的连接，断开的是它
    if (this.ended) {
      return;
    }
    this.device.gatt?.disconnect();
    this.end(undefined);
  }

  private readonly onNotify = (event: Event) => {
    const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
    if (value && value.byteLength) {
      // 复制一份：Chrome 可能复用这块内存
      this.events?.data(new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)));
    }
  };

  private readonly onChipNotify = (event: Event) => {
    const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
    if (value && value.byteLength) {
      this.chipEvents?.data(new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)));
    }
  };

  private readonly onCompanionNotify = (event: Event) => {
    const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
    if (!value || !value.byteLength) {
      return;
    }
    const chunk = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    this.companionBuffer += new TextDecoder().decode(chunk);
    let nl = this.companionBuffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.companionBuffer.slice(0, nl).trim();
      this.companionBuffer = this.companionBuffer.slice(nl + 1);
      if (line) {
        try {
          const msg = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string };
          if (typeof msg.id === 'number') {
            const pending = this.companionPending.get(msg.id);
            if (pending) {
              clearTimeout(pending.timer);
              this.companionPending.delete(msg.id);
              if (msg.ok) {
                pending.resolve(msg.result);
              } else {
                pending.reject(new Error(msg.error || 'companion error'));
              }
            }
          }
        } catch {
          /* ignore malformed line */
        }
      }
      nl = this.companionBuffer.indexOf('\n');
    }
  };

  private readonly onDisconnected = () => {
    this.end(new Error('bluetooth disconnected'));
  };

  private end(error: unknown): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.device.removeEventListener('gattserverdisconnected', this.onDisconnected);
    this.rx?.removeEventListener('characteristicvaluechanged', this.onNotify);
    this.chipRx?.removeEventListener('characteristicvaluechanged', this.onChipNotify);
    this.companionChar?.removeEventListener('characteristicvaluechanged', this.onCompanionNotify);
    for (const [, pending] of this.companionPending) {
      clearTimeout(pending.timer);
      pending.reject(error ?? new Error('bluetooth closed'));
    }
    this.companionPending.clear();
    this.chipEvents?.closed(error);
    this.events?.closed(error);
  }
}
