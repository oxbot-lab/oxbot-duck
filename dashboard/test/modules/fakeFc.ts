// 测试用的两种假 Web Serial 串口：
// - FakeFcPort：USB 编号和机器鸭一样（2E3C:5740）、板上却不是机器鸭固件（比如出厂的 Betaflight）。机器鸭的帧一概不回答；
//   和 Betaflight 一样，MSP 帧以外收到 '#' 进 CLI、收到 'R'（默认的 reboot_character）就重启、串口消失：机器鸭的帧不能碰上。
// - FakeSerialPort：把模拟机器鸭（sim/fakeDuck.ts）包成串口。

import type { Transport } from '../../src/transport/transport';

export class FakeFcPort {
  readonly writes: Uint8Array[] = [];
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  /** 收到 '#' 进了 CLI */
  cliEntered = false;
  /** 收到 'R' 重启了 */
  rebooted = false;
  /** 打开过几次 */
  opens = 0;
  private out: ReadableStreamDefaultController<Uint8Array> | null = null;

  getInfo(): SerialPortInfo {
    return { usbVendorId: 0x2e3c, usbProductId: 0x5740 };
  }

  async open(): Promise<void> {
    if (this.rebooted) {
      throw new DOMException('The device has been lost.', 'NetworkError');
    }
    this.opens += 1;
    this.readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.out = c;
      },
    });
    this.writable = new WritableStream<Uint8Array>({ write: (chunk) => this.receive(new Uint8Array(chunk)) });
  }

  async close(): Promise<void> {}

  /** 发出去的机器鸭的帧（'O' 'X' 开头） */
  sentFrames(): Uint8Array[] {
    return this.writes.filter((w) => w[0] === 0x4f && w[1] === 0x58);
  }

  private receive(bytes: Uint8Array): void {
    this.writes.push(bytes);
    if (bytes.includes(0x23)) {
      this.cliEntered = true;
    }
    if (bytes.includes(0x52) && !this.rebooted) {
      this.rebooted = true;
      setTimeout(() => this.out?.error(new DOMException('The device has been lost.', 'NetworkError')), 5);
    }
  }
}

/** 把一个 Transport（模拟的机器鸭）包成 Web Serial 的串口：USB 编号默认是 机器鸭的 2E3C:5740 */
export class FakeSerialPort {
  readonly writes: Uint8Array[] = [];
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  opens = 0;

  constructor(
    private readonly device: Transport,
    private readonly info: SerialPortInfo = { usbVendorId: 0x2e3c, usbProductId: 0x5740 },
  ) {}

  getInfo(): SerialPortInfo {
    return this.info;
  }

  async open(): Promise<void> {
    this.opens += 1;
    let out!: ReadableStreamDefaultController<Uint8Array>;
    this.readable = new ReadableStream<Uint8Array>({ start: (c) => (out = c) });
    this.writable = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        this.writes.push(new Uint8Array(chunk));
        await this.device.write(new Uint8Array(chunk));
      },
    });
    await this.device.start({
      data: (chunk) => out.enqueue(chunk),
      closed: (error) => (error ? out.error(error) : out.close()),
    });
  }

  async close(): Promise<void> {}
}
