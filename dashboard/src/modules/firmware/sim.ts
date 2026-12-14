// 演示和测试用的固件镜像，和经蓝牙更新时板上的蓝牙芯片。镜像内容是假的，格式是对的。
// 更新固件本身的模拟（板子重启进 DFU、ROM 引导程序）在核心：sim/fakeDuck.ts 回答 BOOTLOADER，
// sim/demoUsb.ts 和 sim/fakeDfuLoader.ts 扮演 USB 上的引导程序。

import type { SimChip, SimChipIo } from '../../sim/handler';
import { FLASH_BASE } from '../../transport/dfu';
import { crc32, decodeMessage, delimited, encodeMessage, IspCmd, IspResult, withLength } from './protocol';

const pattern = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + seed + (i >> 8)) & 0xff);

/**
 * 固件镜像：开头是向量表（栈顶在 SRAM、复位入口在镜像里），walkAll 时里面带一个 "DOMF"。
 * 默认大小和 2026-11 的 walk-all int8-g32 固件差不多（285,728 字节）。
 */
export function makeFirmwareImage({ bytes = 285728, walkAll = true } = {}): Uint8Array {
  const image = pattern(bytes, 3);
  const v = new DataView(image.buffer);
  v.setUint32(0, 0x20010000, true);
  v.setUint32(4, FLASH_BASE + ((Math.min(0xab4c, bytes - 2) & ~1) | 1), true);
  // 别处碰巧出现的 DOMF 去掉，只在 walkAll 时放一个
  for (let i = 8; i + 4 <= image.length; i++) {
    if (image[i] === 0x44 && image[i + 1] === 0x4f && image[i + 2] === 0x4d && image[i + 3] === 0x46) {
      image[i] = 0;
    }
  }
  if (walkAll) {
    image.set([0x44, 0x4f, 0x4d, 0x46], Math.min(0x1000, image.length - 4));
  }
  return image;
}

// ---------- 板上的蓝牙芯片 ----------
//
// 照 Oxbot Duck 蓝牙固件的格式回答刷飞控的三条命令（105–107，格式见 protocol.ts），别的命令回失败：
// - 飞控要在 ROM 里（发过 BOOTLOADER），不然回 65；开始时回两次擦除进度（64）再回 0；
// - 每块检查 CRC 和 dataId，回 0 和期望的下一个 dataId；结束时回校验进度 50、100，然后飞控从写进去的固件启动；
// - 测试可以让第几块回错误码、哪个命令不回答。
// 芯片失败时真的回什么结果码没核对。

/** 不认识的命令回的结果码（编的） */
const UNKNOWN_COMMAND = 1;

export interface FakeBtChipOptions {
  /** 这些命令不回答 */
  silent?: readonly number[];
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** 拆开可靠包：[CRC-32][dataId][数据] */
function openReliable(content: Uint8Array): { dataId: number; data: Uint8Array; crcOk: boolean } | null {
  if (content.length < 5) {
    return null;
  }
  const crc = new DataView(content.buffer, content.byteOffset, content.byteLength).getUint32(0, true);
  return { dataId: content[4]!, data: content.subarray(5), crcOk: crc32(content.subarray(4)) === crc };
}

export class FakeBtChip implements SimChip {
  /** 每种命令收到了几次 */
  readonly received = new Map<number, number>();
  /** 正在刷飞控：开始包说的大小、收到的块 */
  private isp: { size: number; next: number; parts: Uint8Array[] } | null = null;
  /** 第几块（从 1 数）回这个错误码（测试用） */
  ispFailBlock: { block: number; resultCode: number } | null = null;

  constructor(private readonly options: FakeBtChipOptions = {}) {}

  connect(io: SimChipIo): (bytes: Uint8Array) => void {
    let buffer: Uint8Array = new Uint8Array(0);
    return (bytes) => {
      buffer = concat(buffer, bytes);
      while (buffer.length >= 2) {
        const size = buffer[0]! | (buffer[1]! << 8);
        if (buffer.length < 2 + size) {
          return;
        }
        const m = decodeMessage(buffer.subarray(2, 2 + size));
        buffer = buffer.slice(2 + size);
        const commandID = m.get(1);
        const content = m.get(2);
        this.answer(typeof commandID === 'number' ? commandID : 0, content instanceof Uint8Array ? content : new Uint8Array(), io);
      }
    };
  }

  private reply(io: SimChipIo, commandID: number, resultCode: number, content: Uint8Array = new Uint8Array(), workMs = 0): void {
    const message = encodeMessage([
      [1, commandID],
      [2, resultCode],
      [3, content],
    ]);
    io.notify(withLength(delimited(message)), workMs);
  }

  private answer(commandID: number, content: Uint8Array, io: SimChipIo): void {
    this.received.set(commandID, (this.received.get(commandID) ?? 0) + 1);
    if (this.options.silent?.includes(commandID)) {
      return;
    }
    switch (commandID) {
      case IspCmd.START:
        return this.ispStart(content, io);
      case IspCmd.WRITE:
        return this.ispWrite(content, io);
      case IspCmd.END:
        return this.ispEnd(io);
      default:
        return this.reply(io, commandID, UNKNOWN_COMMAND);
    }
  }

  private ispStart(content: Uint8Array, io: SimChipIo): void {
    const packet = openReliable(content);
    if (!packet?.crcOk || packet.dataId !== 0 || packet.data.length !== 12) {
      return this.reply(io, IspCmd.START, IspResult.BAD_PACKET);
    }
    if (!io.mcu?.inRom()) {
      this.isp = null;
      return this.reply(io, IspCmd.START, IspResult.NO_FC, new Uint8Array(), 1000);
    }
    const size = new DataView(packet.data.buffer, packet.data.byteOffset, packet.data.byteLength).getUint32(4, true);
    this.isp = { size, next: 1, parts: [] };
    // 整片擦除要一会儿：先报两次进度
    this.reply(io, IspCmd.START, IspResult.PROGRESS, Uint8Array.of(40), 600);
    this.reply(io, IspCmd.START, IspResult.PROGRESS, Uint8Array.of(90), 1200);
    this.reply(io, IspCmd.START, IspResult.OK, new Uint8Array(), 1500);
  }

  private ispWrite(content: Uint8Array, io: SimChipIo): void {
    const packet = openReliable(content);
    const isp = this.isp;
    if (!isp || !packet?.crcOk || packet.dataId !== (isp.next & 0xff)) {
      return this.reply(io, IspCmd.WRITE, IspResult.BAD_PACKET);
    }
    if (this.ispFailBlock?.block === isp.next) {
      return this.reply(io, IspCmd.WRITE, this.ispFailBlock.resultCode);
    }
    isp.parts.push(packet.data.slice());
    isp.next += 1;
    this.reply(io, IspCmd.WRITE, IspResult.OK, Uint8Array.of(isp.next & 0xff), 50);
  }

  private ispEnd(io: SimChipIo): void {
    const isp = this.isp;
    this.isp = null;
    const written = new Uint8Array(isp?.parts.reduce((n, part) => n + part.length, 0) ?? 0);
    let o = 0;
    for (const part of isp?.parts ?? []) {
      written.set(part, o);
      o += part.length;
    }
    if (!isp || written.length !== isp.size || !io.mcu) {
      return this.reply(io, IspCmd.END, IspResult.VERIFY);
    }
    this.reply(io, IspCmd.END, IspResult.PROGRESS, Uint8Array.of(50), 800);
    this.reply(io, IspCmd.END, IspResult.PROGRESS, Uint8Array.of(100), 1600);
    io.mcu.boot(written);
  }
}

export const createFirmwareChip = (): FakeBtChip => new FakeBtChip();
