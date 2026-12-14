// 更新固件（OTA）：USB 上照 duck-onboard web/js/app.js 的 flash()，那边在真板上用过；蓝牙见文件后面的 flashOverBluetooth。
//
// USB：
// 1. 发 BOOTLOADER（"DFU!"）：板子回 OK，0.1 秒后广播断力、断开 USB，重启进 AT32 的 ROM DFU 引导程序；
//    板子不肯重启（上着力、有程序占着舵机）时回失败，这里报 refused，带着板子说的原因。
// 2. 等 DFU 设备（2e3c:df11）出现。以前授权过就直接用；第一次要用户再点一下、在 Chrome 的列表里选它
//    （WebUSB 的选择框只能在一次点击里弹出，第一次点"安装"的那一下已经过期了）。
// 3. 擦除、写入、读回比对，然后让引导程序跳到新固件。
// 4. 等新固件出现在 USB 上、重新连上、读到第一份 STATUS。
//    刷的不是机器鸭固件时不等机器鸭：写完、读回一样就算完。
//
// 板子没反应（比如固件坏了）、板上不是机器鸭固件（出厂的 Betaflight）时，用户按住 BOOT 键插线，让它直接进 DFU：
// 这时没有连着的板子，直接走第 2 步。

import { Op } from '../../protocol/commands';
import type { BoardReason } from '../../protocol/errors';
import { reasonOf, ReplyError, TimeoutError } from '../../protocol/errors';
import type { DuckConnection } from '../../services/connection';
import type { DuckStatus } from '../../protocol/status';
import type { DfuPhase, DfuUsbDevice } from '../../transport/dfu';
import { DfuSe, FLASH_BASE, FLASH_SIZE } from '../../transport/dfu';
import type { ChipChannel } from '../../transport/transport';
import type { ChipReply } from './protocol';
import { ChipReplyDecoder, encodeChipRequest, ISP_BLOCK_BYTES, IspCmd, IspResult, ispStartContent, reliablePacket } from './protocol';

// ---------- 固件文件 ----------

/** size：太小或比片内 Flash 大；stack：第一个字不是 SRAM 里的栈顶；reset：复位入口不在镜像里或不是 Thumb 地址 */
export interface ImageProblem {
  code: 'size' | 'stack' | 'reset';
  value: string;
}

/** duck-onboard 的 .bin 以向量表开头：先是 SRAM 里的初始栈顶，再是镜像里的复位入口（Thumb，最低位是 1） */
export function checkImage(bytes: Uint8Array, maxLength = FLASH_SIZE): ImageProblem | null {
  if (bytes.length < 8 || bytes.length > maxLength) {
    return { code: 'size', value: String(bytes.length) };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sp = view.getUint32(0, true);
  const reset = view.getUint32(4, true);
  if (sp <= 0x20000000 || sp > 0x20080000 || sp % 4) {
    return { code: 'stack', value: `0x${sp.toString(16)}` };
  }
  if (!(reset & 1) || reset < FLASH_BASE || reset >= FLASH_BASE + bytes.length) {
    return { code: 'reset', value: `0x${reset.toString(16)}` };
  }
  return null;
}

const DOMF = [0x44, 0x4f, 0x4d, 0x46];

/**
 * 看起来是不是"走路 + 全部动作"固件：只有它带片外 Flash 的模型存储，代码里有模型文件头的 "DOMF"。
 * 它第一次启动会把 EOPB0 改到第 0 档（512 KB SRAM），页面要先征得用户同意。
 * 本版固件只支持这一种，所以不是它的就当作别的固件。
 */
export function looksWalkAll(bytes: Uint8Array): boolean {
  for (let i = bytes.indexOf(DOMF[0]!); i >= 0 && i + 4 <= bytes.length; i = bytes.indexOf(DOMF[0]!, i + 1)) {
    if (bytes[i + 1] === DOMF[1] && bytes[i + 2] === DOMF[2] && bytes[i + 3] === DOMF[3]) {
      return true;
    }
  }
  return false;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- 刷写 ----------

export type FlashStep = 'restart' | 'findDfu' | 'pickDfu' | 'erase' | 'write' | 'verify' | 'start';

/**
 * - refused：板子拒绝重启，why 是它说的原因（上着力、有程序占着舵机……）；
 * - noDfu：等不到 DFU 设备，用户也没选；
 * - notInDfu：板子没进 DFU、重启回了原来的固件（实际用的时候偶尔会这样，要按住 BOOT 键插线）；
 * - mismatch：读回来和文件不一样（address 是第一个不一样的地址）；
 * - bleStart、bleWrite：经蓝牙刷，还没开始写（板子没擦，拔插电池就回到原来的固件）、写到一半断了；
 *   result 是蓝牙芯片回的结果码，null 是芯片没回答或者蓝牙断了。
 * USB 层面的错误原样抛出（DfuError、DOMException）。
 */
export class FlashError extends Error {
  constructor(
    readonly code: 'refused' | 'noDfu' | 'notInDfu' | 'mismatch' | 'bleStart' | 'bleWrite',
    readonly address: number | null = null,
    readonly result: number | null = null,
    readonly why: BoardReason | null = null,
  ) {
    super(result === null ? code : `${code} (result ${result})`);
    this.name = 'FlashError';
  }
}

/** 找 DFU 设备要的 */
export interface DfuEnv {
  /** 以前授权过、现在插着的 DFU 设备 */
  grantedDfu(): Promise<DfuUsbDevice | null>;
  /** 找不到授权过的：请用户点一下、在列表里选，或者等它自己出现。等不到就抛错（FlashError 原样抛出） */
  chooseDfu(): Promise<DfuUsbDevice>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export interface FlashEnv extends DfuEnv {
  /** 让连着的板子重启进 DFU（发 BOOTLOADER）；没连着板子时为 null */
  restartIntoDfu: (() => Promise<void>) | null;
  /** 新固件启动后重新连上，返回它的第一份 STATUS；超时返回 null */
  waitForFirmware(timeoutMs: number): Promise<DuckStatus | null>;
}

export interface FlashEvents {
  step(step: FlashStep): void;
  progress(phase: DfuPhase, done: number, total: number): void;
}

export interface FlashResult {
  /** 机器鸭固件的第一份 STATUS；没等到（要拔插一次 USB）、或者刷的不是机器鸭固件时是 null */
  status: DuckStatus | null;
  /** DFU 接口的名字和每块字节数，给人看 */
  device: { name: string; transferSize: number };
  writeSeconds: number;
  /** 读回比对过、完全一样；读不回来时是 false，写入本身已经完成 */
  verified: boolean;
}

/** 等 DFU 设备出现的时间：板子回 OK 后 0.3 秒断开 USB，ROM 引导程序再枚举出来 */
const DFU_APPEAR_MS = 4000;

/** 发 BOOTLOADER 让连着的机器鸭重启进 DFU。板子回了失败（上着力、有程序占着舵机……）就报 refused，带着原因 */
export async function restartDuck(restartIntoDfu: () => Promise<void>): Promise<void> {
  try {
    await restartIntoDfu();
  } catch (error) {
    if (error instanceof ReplyError) {
      throw new FlashError('refused', null, null, reasonOf(error));
    }
    // 超时或连接已断：板子可能已经在重启了，接着找 DFU 设备
  }
}

/**
 * 找 DFU 设备。restarted：刚让板子重启进 DFU，先等一会儿它出现（findDfu，授权过才看得见）；
 * 还没有就请用户选（pickDfu）。都等不到报 noDfu。
 */
export async function findDfu(env: DfuEnv, step: (step: 'findDfu' | 'pickDfu') => void, restarted: boolean): Promise<DfuUsbDevice> {
  const sleep = env.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = env.now ?? (() => performance.now());
  let device: DfuUsbDevice | null = null;
  if (restarted) {
    step('findDfu');
    const end = now() + DFU_APPEAR_MS;
    while (!device && now() < end) {
      await sleep(250);
      device = await env.grantedDfu();
    }
  }
  if (!device) {
    step('pickDfu');
    try {
      device = await env.chooseDfu();
    } catch (error) {
      throw error instanceof FlashError ? error : new FlashError('noDfu');
    }
  }
  return device;
}

export async function flashFirmware(image: Uint8Array, env: FlashEnv, events: FlashEvents): Promise<FlashResult> {
  const now = env.now ?? (() => performance.now());

  let device = await env.grantedDfu();
  if (!device) {
    if (env.restartIntoDfu) {
      events.step('restart');
      await restartDuck(env.restartIntoDfu);
    }
    device = await findDfu(env, (step) => events.step(step), env.restartIntoDfu !== null);
  }

  const dfu = new DfuSe(device);
  let open = true;
  try {
    await dfu.open();
    await dfu.selectAlt(0);
    const info = { name: dfu.layout?.name ?? '?', transferSize: dfu.transferSize };
    let phase: DfuPhase | null = null;
    const progress = (p: DfuPhase, done: number, total: number) => {
      if (p !== phase) {
        phase = p;
        events.step(p);
      }
      events.progress(p, done, total);
    };
    const t0 = now();
    await dfu.program(FLASH_BASE, image, progress);
    const writeSeconds = (now() - t0) / 1000;

    let verified = false;
    let back: Uint8Array | null = null;
    try {
      back = await dfu.read(FLASH_BASE, image.length, progress);
    } catch {
      /* 读不回来：写入本身已经完成，照样启动，页面提示没校验 */
    }
    if (back) {
      const bad = back.findIndex((b, i) => b !== image[i]);
      if (bad >= 0) {
        throw new FlashError('mismatch', FLASH_BASE + bad);
      }
      verified = true;
    }

    await dfu.leave(FLASH_BASE);
    await dfu.close();
    open = false;
    events.step('start');
    if (!looksWalkAll(image)) {
      // 不是机器鸭固件：等机器鸭连上只会等到"新固件没有出现在 USB 上"，写完就算完
      return { device: info, writeSeconds, verified, status: null };
    }
    // walk-all 固件第一次启动先改 EOPB0 再复位，所以多等一会儿
    const status = await env.waitForFirmware(20000);
    return { device: info, writeSeconds, verified, status };
  } finally {
    if (open) {
      await dfu.close();
    }
  }
}

// ---------- 和蓝牙芯片一问一答 ----------
//
// 一次只有一条在等回复，回复按命令号配对，别的命令号的回复丢掉；不自动重发。超时从请求写完开始算。

/** 一条命令的默认超时 */
export const CHIP_TIMEOUT_MS = 3000;

export class ChipTimeoutError extends Error {
  constructor(readonly commandID: number, ms: number) {
    super(`the bluetooth chip did not answer command ${commandID} within ${ms} ms`);
    this.name = 'ChipTimeoutError';
  }
}

export class ChipClosedError extends Error {
  constructor() {
    super('bluetooth disconnected');
    this.name = 'ChipClosedError';
  }
}

interface Waiting {
  commandID: number;
  resolve(reply: ChipReply): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout> | null;
  /** 进度回复（结果码 progressCode）：交给 onProgress，它返回 true 就当是最后的回复，否则重新计时、接着等 */
  progress: { code: number; onProgress(reply: ChipReply): boolean | void } | null;
  rearm(): void;
}

export interface ChipRequestOptions {
  /** 这个结果码的回复是进度（刷飞控固件时是 64）：交给 onProgress，超时重新计，接着等最后的回复 */
  progressCode?: number;
  /** 返回 true：这条进度就是最后的回复（比如报到 100%），request 带着它返回 */
  onProgress?: (reply: ChipReply) => boolean | void;
}

/** 和蓝牙芯片说话：同一条连接只有一个（chipClientOf），保证一次只有一条在等 */
export class ChipClient {
  private readonly decoder = new ChipReplyDecoder();
  private waiting: Waiting | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private opened: Promise<void> | null = null;
  private isClosed = false;
  private readonly onClose: (() => void)[] = [];

  constructor(private readonly channel: ChipChannel) {}

  get closed(): boolean {
    return this.isClosed;
  }

  /** 发一条命令、等它的回复（不管结果码是几都返回，由调用方判断） */
  request(commandID: number, content: Uint8Array = new Uint8Array(), timeoutMs = CHIP_TIMEOUT_MS, options: ChipRequestOptions = {}): Promise<ChipReply> {
    const run = () => this.send(commandID, content, timeoutMs, options);
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /** 等连接断开（芯片重启）：ms 之内断开了是 true */
  whenClosed(ms: number): Promise<boolean> {
    if (this.isClosed) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      this.onClose.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async send(commandID: number, content: Uint8Array, timeoutMs: number, options: ChipRequestOptions): Promise<ChipReply> {
    if (this.isClosed) {
      throw new ChipClosedError();
    }
    this.opened ??= this.channel.open({ data: (chunk) => this.feed(chunk), closed: () => this.close() }).catch((error: unknown) => {
      this.opened = null;
      throw error;
    });
    await this.opened;
    // 上一条超时留下的半条回复不会再有下文
    this.decoder.reset();
    return new Promise<ChipReply>((resolve, reject) => {
      const progress =
        options.progressCode !== undefined ? { code: options.progressCode, onProgress: options.onProgress ?? (() => {}) } : null;
      const waiting: Waiting = { commandID, resolve, reject, timer: null, progress, rearm: () => {} };
      const finish = () => {
        if (waiting.timer) {
          clearTimeout(waiting.timer);
        }
        if (this.waiting === waiting) {
          this.waiting = null;
        }
      };
      waiting.resolve = (reply) => {
        finish();
        resolve(reply);
      };
      waiting.reject = (error) => {
        finish();
        reject(error);
      };
      waiting.rearm = () => {
        if (waiting.timer) {
          clearTimeout(waiting.timer);
        }
        waiting.timer = setTimeout(() => waiting.reject(new ChipTimeoutError(commandID, timeoutMs)), timeoutMs);
      };
      this.waiting = waiting;
      this.channel.write(encodeChipRequest(commandID, content)).then(
        () => {
          if (this.waiting === waiting) {
            waiting.rearm();
          }
        },
        (error: unknown) => waiting.reject(this.isClosed ? new ChipClosedError() : error),
      );
    });
  }

  private feed(chunk: Uint8Array): void {
    for (const reply of this.decoder.feed(chunk)) {
      const w = this.waiting;
      if (w && reply.commandID === w.commandID) {
        if (w.progress && reply.resultCode === w.progress.code) {
          if (w.progress.onProgress(reply) === true) {
            w.resolve(reply);
          } else {
            w.rearm();
          }
        } else {
          w.resolve(reply);
        }
      }
    }
  }

  private close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.waiting?.reject(new ChipClosedError());
    for (const fn of this.onClose.splice(0)) {
      fn();
    }
  }
}

const clients = new WeakMap<ChipChannel, ChipClient>();

/** 这条连接上和蓝牙芯片说话的客户端（chip 是 DuckConnection.chip）；没有芯片通道（USB）时是 null */
export function chipClientOf(chip: ChipChannel | null): ChipClient | null {
  if (!chip) {
    return null;
  }
  let client = clients.get(chip);
  if (!client) {
    client = new ChipClient(chip);
    clients.set(chip, client);
  }
  return client;
}

// ---------- 经蓝牙更新 ----------
//
// 网页把 .bin 交给板上蓝牙芯片，芯片自己说 ROM 串口引导程序的协议（protocol.ts 的 IspCmd）：
// 1. 暂停会话读 STATUS：板子在 ROM 里不认这些帧，大回复也会和刷写抢蓝牙；
// 2. 经透传发 BOOTLOADER：板子回 OK，0.3 秒后重启进 ROM。ROM 在 USB 插着时只认 USB，所以要拔掉 USB 线；
//    没回答（比如上一次断在一半、板子已经在 ROM 里）照样往下走；
// 3. 105 让芯片连上 ROM 并整片擦除，106 每 500 字节一块，107 结束并校验。进度回复（64）不算最后的回复；
// 4. 芯片校验完让板子从新固件启动：恢复读 STATUS，等新固件的第一份。
// Oxbot Duck 蓝牙固件 0.1.1 起有这三条命令，2026-11-25 在真板上刷成过一次。

/** 发了 BOOTLOADER 等多久再找 ROM：板子回 OK 后约 0.3 秒重启 */
export const ROM_START_MS = 1000;
/** 开始（整片擦除）、结束（校验）每次进度之间最多等多久 */
export const ISP_LONG_MS = 60000;
/** 一块最多等多久；没回答再发两次（同一个 dataId） */
export const ISP_BLOCK_MS = 3000;
const ISP_BLOCK_TRIES = 3;

export interface BleTiming {
  romStartMs: number;
  longMs: number;
  blockMs: number;
}

const BLE_TIMING: BleTiming = { romStartMs: ROM_START_MS, longMs: ISP_LONG_MS, blockMs: ISP_BLOCK_MS };

export interface BleFlashEnv {
  link: Pick<DuckConnection, 'request' | 'pausePolling'>;
  chip: ChipClient;
  timing?: BleTiming;
  /** 读 STATUS 恢复以后，等新固件的第一份 */
  waitForFirmware(timeoutMs: number): Promise<DuckStatus | null>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export interface BleFlashResult {
  writeSeconds: number;
  status: DuckStatus | null;
}

/**
 * 板子已经在 ROM 的串口引导程序里：经蓝牙芯片整片擦除、每 500 字节一块写入、校验（命令 105–107），返回写入用了几秒。
 * 怎么进 ROM、刷完等什么由 flashOverBluetooth 定。
 * 没能开始抛 FlashError bleStart（芯片连不上 ROM 时还没擦），之后断了、芯片报错抛 bleWrite。
 */
async function ispFlash(image: Uint8Array, chip: ChipClient, events: FlashEvents, options: { timing?: BleTiming; now?: () => number } = {}): Promise<number> {
  const now = options.now ?? (() => performance.now());
  const timing = options.timing ?? BLE_TIMING;
  /** 一条命令：等最后的回复（0，或者进度报到 100%），进度交给 onProgress；别的结果码抛 FlashError */
  const ask = async (code: 'bleStart' | 'bleWrite', command: number, content: Uint8Array, ms: number, onProgress?: (percent: number) => void) => {
    let reply: ChipReply;
    try {
      reply = await chip.request(command, content, ms, {
        progressCode: IspResult.PROGRESS,
        onProgress: (r) => {
          const percent = r.content[0] ?? 0;
          onProgress?.(Math.min(percent, 100));
          return percent >= 100;
        },
      });
    } catch (error) {
      if (error instanceof ChipTimeoutError || error instanceof ChipClosedError) {
        throw new FlashError(code, null, null);
      }
      throw error;
    }
    if (reply.resultCode !== IspResult.OK && reply.resultCode !== IspResult.PROGRESS) {
      throw new FlashError(code, null, reply.resultCode);
    }
  };

  events.step('erase');
  events.progress('erase', 0, 100);
  await ask('bleStart', IspCmd.START, ispStartContent(FLASH_BASE, image.length), timing.longMs, (p) => events.progress('erase', p, 100));

  events.step('write');
  const t0 = now();
  let block = 0;
  for (let o = 0; o < image.length; o += ISP_BLOCK_BYTES) {
    block += 1;
    const chunk = image.subarray(o, Math.min(o + ISP_BLOCK_BYTES, image.length));
    const packet = reliablePacket(block, chunk);
    for (let attempt = 1; ; attempt++) {
      try {
        await ask('bleWrite', IspCmd.WRITE, packet, timing.blockMs);
        break;
      } catch (error) {
        if (!(error instanceof FlashError && error.result === null && attempt < ISP_BLOCK_TRIES && !chip.closed)) {
          throw error;
        }
      }
    }
    events.progress('write', o + chunk.length, image.length);
  }
  const writeSeconds = (now() - t0) / 1000;

  events.step('verify');
  events.progress('verify', 0, 100);
  // 校验完回 0，或者进度报到 100
  await ask('bleWrite', IspCmd.END, new Uint8Array(), timing.longMs, (p) => events.progress('verify', p, 100));
  return writeSeconds;
}

export async function flashOverBluetooth(image: Uint8Array, env: BleFlashEnv, events: FlashEvents): Promise<BleFlashResult> {
  const sleep = env.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timing = env.timing ?? BLE_TIMING;
  const resume = await env.link.pausePolling();
  let writeSeconds = 0;
  try {
    events.step('restart');
    try {
      await env.link.request(Op.BOOTLOADER, new TextEncoder().encode('DFU!'), { timeoutMs: 1500 });
    } catch (error) {
      if (error instanceof ReplyError) {
        throw new FlashError('refused', null, null, reasonOf(error));
      }
      if (!(error instanceof TimeoutError)) {
        throw error;
      }
    }
    await sleep(timing.romStartMs);
    writeSeconds = await ispFlash(image, env.chip, events, { timing, now: env.now });
  } finally {
    resume();
  }
  events.step('start');
  const status = await env.waitForFirmware(looksWalkAll(image) ? 20000 : 12000);
  return { writeSeconds, status };
}
