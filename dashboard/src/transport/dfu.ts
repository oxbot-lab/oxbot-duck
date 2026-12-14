// 更新固件的第二步：板子重启进 AT32 的 ROM DFU 引导程序以后，经 WebUSB 写片内 Flash。
//
// DFU 1.1 加 ST 的 DfuSe 命令（AN3156），只用 `dfu-util -s 0x08000000:leave` 用到的那几条。
// 照抄 duck-onboard web/js/dfu.js（那边在真板上用过）。alt 0 是片内 Flash，alt 1 是选项字节；这里只写 alt 0，
// 不写选项字节（EOPB0 由 walk-all 固件第一次启动时自己改，docs/protocol.md STATUS 偏移 501）。
//
// 只搬字节，不管固件文件对不对：那是固件模块（modules/firmware/flow.ts）的事。

/** ROM DFU 引导程序的 USB VID:PID */
export const DFU_USB = { vendorId: 0x2e3c, productId: 0xdf11 } as const;
export const FLASH_BASE = 0x08000000;
export const FLASH_SIZE = 1024 * 1024;
/** 选项字节（USD，alt 1）：512 字节 */
export const USD_BASE = 0x1fffc000;
export const USD_SIZE = 512;

/** AT32F435 的 ROM 引导程序报的布局（dfu-util -l，2026-10-20），给读不到接口名字的浏览器用 */
const KNOWN_LAYOUTS = ['@Internal Flash   /0x08000000/512*002Kg', '@Option byte   /0x1FFFC000/01*512 g'];

const Request = { DNLOAD: 1, UPLOAD: 2, GETSTATUS: 3, CLRSTATUS: 4, ABORT: 6 } as const;
const State = { IDLE: 2, DNLOAD_SYNC: 3, DNBUSY: 4, DNLOAD_IDLE: 5, ERROR: 10 } as const;
const UNITS: Record<string, number> = { '': 1, B: 1, K: 1024, M: 1024 * 1024 };

/**
 * DfuSe 用到的 USBDevice 方法。真的是 navigator.usb 给的 USBDevice；
 * 演示和测试用 sim/fakeDfuLoader.ts，它照 ROM 引导程序的规矩回答。
 */
export type DfuUsbDevice = Pick<
  USBDevice,
  'open' | 'close' | 'configuration' | 'selectConfiguration' | 'claimInterface' | 'selectAlternateInterface' | 'controlTransferIn' | 'controlTransferOut'
>;

export interface Segment {
  start: number;
  sectorSize: number;
  count: number;
  end: number;
  readable: boolean;
  erasable: boolean;
  writable: boolean;
}

export interface Layout {
  name: string;
  segments: Segment[];
}

/** "@Internal Flash   /0x08000000/512*002Kg" → 等大扇区的段。最后的字母是位：1 可读、2 可擦、4 可写 */
export function parseLayout(name: string | null | undefined): Layout | null {
  const match = /^@([^/]*)\/(.+)$/.exec(name ?? '');
  if (!match) {
    return null;
  }
  const parts = match[2]!.split('/');
  const segments: Segment[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    let start = parseInt(parts[i]!, 16);
    for (const field of parts[i + 1]!.split(',')) {
      const m = /^\s*(\d+)\*(\d+)\s*([BKM]?)\s*([a-g])\s*$/.exec(field);
      if (!m || Number.isNaN(start)) {
        return null;
      }
      const count = Number(m[1]);
      const sectorSize = Number(m[2]) * UNITS[m[3]!]!;
      const bits = m[4]!.charCodeAt(0) - 96;
      segments.push({
        start,
        sectorSize,
        count,
        end: start + count * sectorSize,
        readable: !!(bits & 1),
        erasable: !!(bits & 2),
        writable: !!(bits & 4),
      });
      start += count * sectorSize;
    }
  }
  return { name: match[1]!.trim(), segments };
}

/** [base, base + length) 碰到的扇区的起始地址；有字节不在可擦写的扇区里就抛 RangeError */
export function sectorsFor(layout: Layout, base: number, length: number): number[] {
  const sectors: number[] = [];
  for (let addr = base; addr < base + length; ) {
    const seg = layout.segments.find((s) => addr >= s.start && addr < s.end);
    if (!seg || !seg.erasable || !seg.writable) {
      throw new RangeError(`0x${addr.toString(16)} is not in erasable, writable flash`);
    }
    const sector = seg.start + Math.floor((addr - seg.start) / seg.sectorSize) * seg.sectorSize;
    sectors.push(sector);
    addr = sector + seg.sectorSize;
  }
  return sectors;
}

export type DfuPhase = 'erase' | 'write' | 'verify';
export type DfuProgress = (phase: DfuPhase, done: number, total: number) => void;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class DfuError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DfuError';
  }
}

export class DfuSe {
  private interfaceNumber = 0;
  private layouts: (Layout | null)[] = [];
  layout: Layout | null = null;
  transferSize = 2048;

  constructor(private readonly device: DfuUsbDevice) {}

  async open(): Promise<void> {
    await this.device.open();
    if (!this.device.configuration) {
      await this.device.selectConfiguration(1);
    }
    const config = this.device.configuration;
    const intf = config?.interfaces.find((i) => i.alternates.some((a) => a.interfaceClass === 0xfe && a.interfaceSubclass === 1));
    if (!intf) {
      throw new DfuError('this USB device has no DFU interface');
    }
    this.interfaceNumber = intf.interfaceNumber;
    this.layouts = intf.alternates.map((a) => parseLayout(a.interfaceName) ?? parseLayout(KNOWN_LAYOUTS[a.alternateSetting]));
    await this.device.claimInterface(this.interfaceNumber);
    this.transferSize = await this.readTransferSize();
  }

  async close(): Promise<void> {
    try {
      await this.device.close();
    } catch {
      /* leave 以后设备已经走了 */
    }
  }

  async selectAlt(alt: number): Promise<void> {
    await this.device.selectAlternateInterface(this.interfaceNumber, alt);
    this.layout = this.layouts[alt] ?? null;
  }

  /** 擦掉镜像覆盖的扇区再写进去。只写 0x08000000 起的片内 Flash：引导程序把选项字节也标成可擦写，这里不碰 */
  async program(base: number, bytes: Uint8Array, onProgress: DfuProgress = () => {}): Promise<void> {
    if (base < FLASH_BASE || base + bytes.length > FLASH_BASE + FLASH_SIZE) {
      throw new RangeError('only the internal flash from 0x08000000 can be written');
    }
    if (!this.layout) {
      throw new DfuError('no flash layout');
    }
    const sectors = sectorsFor(this.layout, base, bytes.length);
    await this.toIdle();
    for (let i = 0; i < sectors.length; i++) {
      await this.command(0x41, sectors[i]!);
      onProgress('erase', i + 1, sectors.length);
    }
    for (let o = 0; o < bytes.length; o += this.transferSize) {
      await this.setAddress(base + o);
      await this.out(Request.DNLOAD, 2, bytes.subarray(o, o + this.transferSize));
      await this.waitDone();
      onProgress('write', Math.min(o + this.transferSize, bytes.length), bytes.length);
    }
  }

  async read(base: number, length: number, onProgress: DfuProgress = () => {}): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    await this.toIdle();
    await this.setAddress(base);
    await this.toIdle();
    for (let block = 0; block * this.transferSize < length; block++) {
      const o = block * this.transferSize;
      const data = await this.in(Request.UPLOAD, 2 + block, Math.min(this.transferSize, length - o));
      out.set(data, o);
      onProgress('verify', o + data.length, length);
    }
    await this.toIdle();
    return out;
  }

  /** 跳到 base 的固件运行；设备随即离开 USB */
  async leave(base = FLASH_BASE): Promise<void> {
    await this.toIdle();
    await this.setAddress(base);
    await this.out(Request.DNLOAD, 2);
    try {
      await this.getStatus();
    } catch {
      /* 已经走了 */
    }
  }

  /** DFU 功能描述符（类型 0x21）里的 wTransferSize */
  private async readTransferSize(): Promise<number> {
    const get = (length: number) =>
      this.device.controlTransferIn({ requestType: 'standard', recipient: 'device', request: 6, value: 0x0200, index: 0 }, length);
    const head = await get(4);
    if (!head.data) {
      return 2048;
    }
    const total = head.data.getUint16(2, true);
    const all = await get(total);
    const d = all.data;
    for (let o = 0; d && o + 2 <= d.byteLength; ) {
      const length = d.getUint8(o);
      const type = d.getUint8(o + 1);
      if (length < 2) {
        break;
      }
      if (type === 0x21 && length >= 7) {
        return d.getUint16(o + 5, true);
      }
      o += length;
    }
    return 2048;
  }

  private async out(request: number, value: number, data: Uint8Array = new Uint8Array(0)): Promise<void> {
    const r = await this.device.controlTransferOut(
      { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber },
      data as Uint8Array<ArrayBuffer>,
    );
    if (r.status !== 'ok') {
      throw new DfuError(`DFU request ${request} failed: ${r.status}`);
    }
  }

  private async in(request: number, value: number, length: number): Promise<Uint8Array> {
    const r = await this.device.controlTransferIn(
      { requestType: 'class', recipient: 'interface', request, value, index: this.interfaceNumber },
      length,
    );
    if (r.status !== 'ok' || !r.data) {
      throw new DfuError(`DFU request ${request} failed: ${r.status}`);
    }
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  private async getStatus(): Promise<{ status: number; pollTimeout: number; state: number }> {
    const d = await this.in(Request.GETSTATUS, 0, 6);
    return { status: d[0]!, pollTimeout: d[1]! | (d[2]! << 8) | (d[3]! << 16), state: d[4]! };
  }

  private async toIdle(): Promise<void> {
    await this.out(Request.ABORT, 0);
    let st = await this.getStatus();
    if (st.state === State.ERROR) {
      await this.out(Request.CLRSTATUS, 0);
      st = await this.getStatus();
    }
    if (st.state !== State.IDLE) {
      throw new DfuError(`DFU state is ${st.state}, not idle`);
    }
  }

  /** DNLOAD 以后一直问，直到设备做完（擦除、写入） */
  private async waitDone(): Promise<void> {
    for (let i = 0; i < 2000; i++) {
      const st = await this.getStatus();
      if (st.state === State.DNBUSY || st.state === State.DNLOAD_SYNC) {
        await sleep(Math.max(st.pollTimeout, 1));
        continue;
      }
      if (st.status !== 0 || st.state === State.ERROR) {
        await this.out(Request.CLRSTATUS, 0).catch(() => {});
        throw new DfuError(`DFU error: status ${st.status}, state ${st.state}`);
      }
      return;
    }
    throw new DfuError('DFU operation timed out');
  }

  private async command(code: number, addr: number): Promise<void> {
    await this.out(Request.DNLOAD, 0, Uint8Array.of(code, addr & 0xff, (addr >>> 8) & 0xff, (addr >>> 16) & 0xff, addr >>> 24));
    await this.waitDone();
  }

  private setAddress(addr: number): Promise<void> {
    return this.command(0x21, addr);
  }
}

/** 以前授权过、现在插着的 DFU 设备 */
export async function grantedDfuDevice(): Promise<USBDevice | null> {
  if (!('usb' in navigator)) {
    return null;
  }
  const devices = await navigator.usb.getDevices();
  return devices.find((d) => d.vendorId === DFU_USB.vendorId && d.productId === DFU_USB.productId) ?? null;
}

/** 弹出 Chrome 的 USB 选择框，只列出 DFU 设备。要在一次点击里调用；用户取消时抛 NotFoundError */
export function requestDfuDevice(): Promise<USBDevice> {
  return navigator.usb.requestDevice({ filters: [DFU_USB] });
}

/**
 * 去哪找 DFU 设备：真板是 WebUSB（上面两个函数），演示是模拟的引导程序（sim/demoUsb.ts）。
 * 更新固件的流程只认这个接口，不管是真是假。
 */
export interface DfuBus {
  /** 以前授权过、现在插着的 DFU 设备 */
  granted(): Promise<DfuUsbDevice | null>;
  /** 让用户在列表里选；要在一次点击里调用。列表是空的或者用户取消时抛 NotFoundError */
  request(): Promise<DfuUsbDevice>;
}

export const webUsbDfuBus: DfuBus = { granted: grantedDfuDevice, request: requestDfuDevice };
