// 模拟的 AT32 ROM DFU 引导程序：扮演 WebUSB 的 USBDevice，只实现 transport/dfu.ts 的 DfuSe 用到的方法。
// 照 duck-onboard web/test/dfu.test.js 的 FakeLoader：
// - Flash 只能把位清成 0（没擦就写会写坏，测试能看出来）；
// - 每次 DNLOAD 以后先报忙（DNBUSY），再报空闲；
// - alt 1 是选项字节，测试检查从来没写过、没擦过。
//
// 演示时 latency 用 realistic：擦一个扇区、写一块都等一会儿，进度条看得见。时间是编的，不是真板实测。

import type { DfuUsbDevice } from '../transport/dfu';
import { FLASH_BASE, USD_BASE } from '../transport/dfu';

const FLASH_LAYOUT = '@Internal Flash   /0x08000000/512*002Kg';
const USD_LAYOUT = '@Option byte   /0x1FFFC000/01*512 g';
const SECTOR = 2048;
const TRANSFER = 2048;

export interface FakeDfuLoaderOptions {
  latency?: 'instant' | 'realistic';
  /** 引导程序跳到新固件、离开 USB 的时候 */
  onLeave?: (address: number) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class FakeDfuLoader implements DfuUsbDevice {
  readonly vendorId = 0x2e3c;
  readonly productId = 0xdf11;
  readonly productName = 'DFU in FS Mode';
  readonly flash = new Uint8Array(1024 * 1024).fill(0x5a);
  readonly usd = new Uint8Array(512).fill(0xff);
  /** 擦过的扇区地址，按顺序 */
  readonly erased: number[] = [];
  usdWrites = 0;
  /** leave 时跳去的地址 */
  left: number | null = null;
  configuration: USBConfiguration | null = null;
  opened = false;

  private state = 2;
  private alt = 0;
  private pointer = 0;
  private pending: { value: number; data: Uint8Array } | null = null;
  private lastPoll = 0;
  private readonly realistic: boolean;
  private readonly onLeave: (address: number) => void;

  constructor(options: FakeDfuLoaderOptions = {}) {
    this.realistic = options.latency === 'realistic';
    this.onLeave = options.onLeave ?? (() => {});
    this.usd.set([0xa5, 0x5a], 0); // FAP 解除
    this.usd.set([0x05, 0xfa], 16); // EOPB0 第 5 档
  }

  async open(): Promise<void> {
    this.opened = true;
  }

  async close(): Promise<void> {
    this.opened = false;
  }

  async selectConfiguration(): Promise<void> {
    this.configuration = {
      configurationValue: 1,
      configurationName: undefined,
      interfaces: [
        {
          interfaceNumber: 0,
          claimed: false,
          alternate: undefined,
          alternates: [
            { alternateSetting: 0, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceProtocol: 2, interfaceName: FLASH_LAYOUT, endpoints: [] },
            { alternateSetting: 1, interfaceClass: 0xfe, interfaceSubclass: 1, interfaceProtocol: 2, interfaceName: USD_LAYOUT, endpoints: [] },
          ],
        },
      ],
    } as unknown as USBConfiguration;
  }

  async claimInterface(): Promise<void> {}

  async selectAlternateInterface(_: number, alt: number): Promise<void> {
    this.alt = alt;
  }

  async controlTransferIn(setup: USBControlTransferParameters, length: number): Promise<USBInTransferResult> {
    if (this.realistic) {
      await sleep(0);
    }
    if (setup.requestType === 'standard') {
      // 配置 9 + 接口 9 + DFU 功能描述符 9（wTransferSize 2048）
      const d = Uint8Array.of(9, 2, 27, 0, 1, 1, 0, 0x80, 50, 9, 4, 0, 0, 0, 0xfe, 1, 2, 0, 9, 0x21, 0x0b, 0xff, 0, 0, 8, 0x1a, 1);
      return { status: 'ok', data: new DataView(d.buffer, 0, Math.min(length, d.length)) };
    }
    if (setup.request === 3) {
      let out = this.state;
      if (this.state === 3) {
        this.execute();
        this.state = 4;
        out = 4;
      } else if (this.state === 4) {
        this.state = 5;
        out = 5;
      }
      const poll = out === 4 ? this.lastPoll : 0;
      return { status: 'ok', data: new DataView(Uint8Array.of(0, poll & 0xff, (poll >> 8) & 0xff, 0, out, 0).buffer) };
    }
    if (setup.request === 2) {
      if (this.state !== 2 && this.state !== 9) {
        return { status: 'stall', data: undefined };
      }
      const [mem, base] = this.memory();
      const at = this.pointer - base + (setup.value - 2) * TRANSFER;
      this.state = 9;
      return { status: 'ok', data: new DataView(mem.slice(at, at + length).buffer) };
    }
    return { status: 'stall', data: undefined };
  }

  async controlTransferOut(setup: USBControlTransferParameters, data: BufferSource = new Uint8Array(0)): Promise<USBOutTransferResult> {
    const bytes = data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    if (setup.request === 1) {
      if (setup.value >= 2 && bytes.length === 0) {
        // 长度 0 的 DNLOAD：跳到 pointer 处的固件
        this.left = this.pointer;
        this.state = 8;
        const address = this.pointer;
        setTimeout(() => this.onLeave(address), this.realistic ? 50 : 0);
        return { status: 'ok', bytesWritten: 0 };
      }
      this.pending = { value: setup.value, data: new Uint8Array(bytes) };
      this.state = 3;
    } else if (setup.request === 6 || setup.request === 4) {
      this.state = 2;
    } else {
      return { status: 'stall', bytesWritten: 0 };
    }
    return { status: 'ok', bytesWritten: bytes.length };
  }

  private memory(): [Uint8Array, number] {
    return this.alt === 0 ? [this.flash, FLASH_BASE] : [this.usd, USD_BASE];
  }

  private execute(): void {
    const { value, data } = this.pending!;
    const [mem, base] = this.memory();
    if (value === 0) {
      const addr = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
      if (data[0] === 0x21) {
        this.pointer = addr;
        this.lastPoll = this.realistic ? 1 : 0;
        return;
      }
      if (data[0] !== 0x41 || this.alt !== 0 || (addr - FLASH_BASE) % SECTOR !== 0) {
        throw new Error(`unexpected DfuSe command ${data[0]} at 0x${addr.toString(16)} on alt ${this.alt}`);
      }
      mem.fill(0xff, addr - base, addr - base + SECTOR);
      this.erased.push(addr);
      this.lastPoll = this.realistic ? 14 : 0;
      return;
    }
    if (this.alt !== 0) {
      this.usdWrites += 1;
    }
    const at = this.pointer - base + (value - 2) * TRANSFER;
    data.forEach((b, i) => {
      mem[at + i]! &= b;
    });
    this.lastPoll = this.realistic ? 18 : 0;
  }
}
