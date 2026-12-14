// USB：duck-onboard 固件的 CDC 串口，经 Web Serial（只有桌面版 Chrome 有）。

import type { Transport, TransportEvents } from './transport';

/** 机器鸭固件的 USB 编号：雅特力标准的虚拟串口，和这块板子出厂的 Betaflight 一样 */
const ARTERY_VCP: SerialPortFilter = { usbVendorId: 0x2e3c, usbProductId: 0x5740 };

/**
 * 机器鸭固件的 USB VID:PID（duck-onboard include/board_config.h）：2E3C:5740。出厂的 Betaflight 也是它，
 * Web Serial 又只给 VID/PID、拿不到产品名，所以列出来、授权过的不一定是机器鸭：连上以后第一条请求（INFO）有没有回答才知道
 * （store/connect.ts）。以前的 1209:0001 不认了。
 */
export const DUCK_USB_FILTERS: SerialPortFilter[] = [ARTERY_VCP];

const matchesFilter = (port: Pick<SerialPort, 'getInfo'>, f: SerialPortFilter): boolean => {
  const info = port.getInfo();
  return info.usbVendorId === f.usbVendorId && info.usbProductId === f.usbProductId;
};

/** 这个口的 USB 编号也可能是别的固件（Betaflight）：读不到 STATUS 时就当作不是机器鸭 */
export const isSharedUsbId = (port: Pick<SerialPort, 'getInfo'>): boolean => matchesFilter(port, ARTERY_VCP);

/** 弹出 Chrome 的串口选择框，只列出机器鸭（和用同一个编号的 Betaflight 板子）。用户取消时抛 NotFoundError */
export async function requestDuckSerialPort(): Promise<SerialPort> {
  return navigator.serial.requestPort({ filters: DUCK_USB_FILTERS });
}

/** 以前授权过、现在插着的机器鸭（和用同一个编号的别的板子）：不用再弹选择框 */
export async function grantedDuckSerialPorts(): Promise<SerialPort[]> {
  const ports = await navigator.serial.getPorts();
  return ports.filter((port) => DUCK_USB_FILTERS.some((f) => matchesFilter(port, f)));
}

export class WebSerialTransport implements Transport {
  readonly port = 'usb' as const;
  readonly simulated = false;
  /** Web Serial 读不到 USB 的产品名：连的是机器鸭的编号，就叫它机器鸭（不是机器鸭的读不到 STATUS，连不上） */
  readonly name = 'Oxbot Duck';
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private closing = false;
  /** 读循环：结束时串口已经关好 */
  private loop: Promise<void> | null = null;

  constructor(private readonly serial: SerialPort) {}

  async start(events: TransportEvents): Promise<void> {
    // CDC 不看波特率，填什么都行
    await this.serial.open({ baudRate: 115200 });
    try {
      await this.serial.setSignals?.({ dataTerminalReady: true }).catch(() => {});
      if (!this.serial.readable || !this.serial.writable) {
        throw new Error('serial port has no streams');
      }
      this.writer = this.serial.writable.getWriter();
      this.reader = this.serial.readable.getReader();
    } catch (error) {
      // 读循环还没启动，由这里释放已打开的串口和可能已拿到的写锁。
      this.writer?.releaseLock();
      await this.serial.close().catch(() => {});
      throw error;
    }
    this.loop = this.readLoop(events);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.writer) {
      throw new Error('serial port is not open');
    }
    await this.writer.write(bytes);
  }

  async close(): Promise<void> {
    if (this.closing) {
      return;
    }
    this.closing = true;
    try {
      await this.serial.setSignals?.({ dataTerminalReady: false }).catch(() => {});
      await this.reader?.cancel();
    } catch {
      /* 已经没了 */
    }
    // 等串口真的关好：接着马上再打开同一个口（自动连试过不是机器鸭、再经 MSP 问它）才不会撞上"已经打开"
    await this.loop;
  }

  private async readLoop(events: TransportEvents): Promise<void> {
    let error: unknown;
    try {
      for (;;) {
        const { value, done } = await this.reader!.read();
        if (done) {
          break;
        }
        if (value?.length) {
          events.data(value);
        }
      }
    } catch (e) {
      // 拔线、板子重启进 DFU
      error = e;
    }
    this.reader?.releaseLock();
    this.writer?.releaseLock();
    try {
      await this.serial.close();
    } catch {
      /* 已经关了 */
    }
    events.closed(this.closing ? undefined : error);
  }
}
