// 模拟板子的片外 Flash 模型存储：照 duck-onboard src/storage/model_store.c、skill_models.c 的规矩回答 MODELS：
// 擦除 1 秒、按顺序写页、最后一页可以重发、COMMIT 核对 CRC-32、CLEAR 清空一个位置。
// 模型只有一种：位置 0 只收走路模型（指令是摇杆），1–14 只收动作；回复 130 字节；模型文件第 4 版，偏移 91 是 0（配音是板上的设置）。
// 一开始位置 0 是标准走路、位置 1 是标准啄地、位置 3 是标准起身（都和网站上模型库里的文件一样，默认装法的位置），
// 别的位置是空的。缓冲区平时给位置 0（走路模型）。
//
// 换固件不影响片外 Flash：演示里"更新固件"以后，新的模拟板子用同一个存储。

import { Op, Reply, Why } from '../../protocol/commands';
import { ProgressState } from '../../protocol/progress';
import type { SimAction, SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import { ACTION_PARAMS } from './library';
import type { ModelParams } from './protocol';
import {
  Command,
  crc32,
  isWalkModel,
  MODEL_FORMAT_VERSION,
  MODEL_HEADER_BYTES,
  MODEL_INFO_BYTES,
  MODEL_INFO_VERSION,
  MODEL_SLOTS,
  SlotState,
  Trigger,
  WALK_SLOT,
} from './protocol';

/** 上传走到哪了：没在上传、在擦、等着写页（固件 src/storage/model_store.c 的 model_upload_t） */
const UploadState = { IDLE: 0, ERASING: 1, WRITING: 2 } as const;

/** 五个动作和走路模型的参数（模型库导出时用的，library.ts）：演示和测试用的模型文件 */
export const PRESETS = ACTION_PARAMS;

interface Header {
  params: ModelParams;
  weights: number;
  selftest: number;
  payloadBytes: number;
  payloadCrc: number;
  sha: number;
  name: string;
}

interface Slot {
  header: Header | null;
  /** STATUS 里这个位置的状态：0 没有，1 就绪 */
  status: number;
  selftest: number;
  /** 用了几次、做完几次（演示用的数） */
  uses: number;
  done: number;
}

/** 演示板子上装着的三个：模型库（library.ts）里的走路、啄地、起身 */
const WALK: Header = { params: PRESETS.walk, weights: 2, selftest: 8, payloadBytes: 229760, payloadCrc: 0x0c351820, sha: 0xdfe9ed12, name: 'walk walk_ox1120_8000' };
const PICK: Header = { params: PRESETS.pick, weights: 2, selftest: 8, payloadBytes: 229760, payloadCrc: 0x9d68de13, sha: 0x2e96c717, name: 'pick pick_ox1120_7500' };
const GETUP: Header = { params: PRESETS.getup, weights: 2, selftest: 8, payloadBytes: 229760, payloadCrc: 0x64f02ac5, sha: 0x2d999cb6, name: 'getup getup_ox1123_5750' };

const ERASE_MS = 1000;
const ERASE_BLOCK = 65536;
const empty = (): Slot => ({ header: null, status: 0, selftest: -1, uses: 0, done: 0 });

function headerFields(raw: Uint8Array): Header | null {
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.length !== MODEL_HEADER_BYTES || v.getUint32(124, true) !== crc32(raw.subarray(0, 124)) || v.getUint16(4, true) !== MODEL_FORMAT_VERSION ||
      raw[91] !== 0) {
    return null;
  }
  const name = raw.subarray(56, 88);
  const end = name.indexOf(0);
  return {
    params: {
      command: raw[8]!,
      trigger: raw[88]!,
      flags: raw[89]!,
      tilt_deg: raw[90]!,
      steps: v.getUint16(92, true),
      min_steps: v.getUint16(94, true),
      phase_steps: v.getUint16(96, true),
      mouth_steps: v.getUint16(98, true),
      leg_alpha: v.getFloat32(100, true),
      head_alpha: v.getFloat32(104, true),
    },
    weights: raw[9]!,
    selftest: v.getUint16(10, true),
    payloadBytes: v.getUint32(12, true),
    payloadCrc: v.getUint32(16, true),
    sha: v.getUint32(20, true),
    name: new TextDecoder().decode(end < 0 ? name : name.subarray(0, end)),
  };
}

export interface ModelStoreContext {
  limp: boolean;
  now: number;
}

export class FakeModelStore {
  readonly slots: Slot[] = Array.from({ length: MODEL_SLOTS }, (_, slot) =>
    slot === WALK_SLOT
      ? { header: WALK, status: 1, selftest: 2.4e-7, uses: 1, done: 0 }
      : slot === 1
        ? { header: PICK, status: 1, selftest: 1.3e-5, uses: 3, done: 3 }
        : slot === 3
          ? { header: GETUP, status: 1, selftest: 2.2e-5, uses: 1, done: 1 }
          : empty(),
  );
  private upload: number = UploadState.IDLE;
  private uploadSlot = 0;
  /** 最近一次 BEGIN 开始的擦除（ProgressState），和它从什么时候到什么时候 */
  private erase: number = ProgressState.NONE;
  private eraseFrom = 0;
  private eraseUntil = 0;
  private pending: Header | null = null;
  private pages: Uint8Array[] = [];
  private written = 0;

  /** STATUS 里每个位置的模型状态；没有能用的走路模型时"可以启动"也是假的（固件的 walker_can_start） */
  statusFields() {
    return { model_status: this.slots.map((s) => s.status), ready: this.slots[WALK_SLOT]!.status === 1 };
  }

  /** 每个位置能用的模型的参数（控制页、走路的模拟要知道哪个位置是什么动作） */
  paramsOf(slot: number): ModelParams | null {
    const s = this.slots[slot];
    return s && s.status === 1 && s.header ? s.header.params : null;
  }

  /**
   * 返回 [状态码, 回复数据]。哪一步没成回的是失败（类别 + 原因），不带位置信息；
   * 顺序照固件（src/storage/skill_models.c）：空的请求 LENGTH、不认识的子命令 NO_STEP；然后除了看（子命令 0），
   * 上着力时回 WALKING；再查这一步的长度和内容。
   */
  handle(request: Uint8Array, ctx: ModelStoreContext): SimReply {
    const cmd = request[0];
    const v = new DataView(request.buffer, request.byteOffset, request.byteLength);
    const slot = cmd === 0 || cmd === 1 || cmd === 4 ? (request[1] ?? 0) : this.uploadSlot;
    const ok = (): SimReply => [Reply.OK, this.info(slot, ctx.now)];
    if (cmd === undefined) {
      return refuse(Why.MALFORMED);
    }
    if (cmd > 4) {
      return refuse(Why.MALFORMED);
    }
    if (cmd !== 0 && !ctx.limp) {
      return refuse(Why.WALKING);
    }
    switch (cmd) {
      case 0:
        return request.length === 2 ? ok() : refuse(Why.MALFORMED);
      case 1: {
        if (request.length !== 2 + MODEL_HEADER_BYTES) {
          return refuse(Why.MALFORMED);
        }
        const h = headerFields(request.subarray(2));
        if (!h) {
          return refuse(Why.MODEL_FILE);
        }
        if (slot < MODEL_SLOTS && (slot === WALK_SLOT) !== isWalkModel(h.params)) {
          return refuse(Why.MODEL_KIND);
        }
        if (slot >= MODEL_SLOTS) {
          return refuse(Why.MODEL_FILE);
        }
        this.upload = UploadState.ERASING;
        this.uploadSlot = slot;
        this.erase = ProgressState.RUNNING;
        this.eraseFrom = ctx.now;
        this.eraseUntil = ctx.now + ERASE_MS;
        this.pending = h;
        this.pages = [];
        this.written = 0;
        // 从 BEGIN 起这个位置就是空的
        this.slots[slot] = empty();
        return ok();
      }
      case 2: {
        if (request.length < 6 || request.length > 5 + 256) {
          return refuse(Why.MALFORMED);
        }
        this.settle(ctx.now);
        if (this.upload === UploadState.ERASING) {
          return refuse(Why.FLASH_BUSY);
        }
        if (this.upload !== UploadState.WRITING) {
          return refuse(Why.ORDER);
        }
        const offset = v.getUint32(1, true);
        const data = request.slice(5);
        const last = this.pages.at(-1);
        if (last && offset === this.written - last.length && data.length === last.length) {
          return ok(); // 上一页的回复丢了，原样重发：回成功，不再写
        }
        if (offset !== this.written || offset % 256 !== 0) {
          return refuse(Why.ORDER);
        }
        this.pages.push(data);
        this.written += data.length;
        return ok();
      }
      case 3: {
        if (request.length !== 1) {
          return refuse(Why.MALFORMED);
        }
        this.settle(ctx.now);
        if (this.upload !== UploadState.WRITING || !this.pending || this.written !== this.pending.payloadBytes) {
          return refuse(Why.ORDER);
        }
        const payload = new Uint8Array(this.written);
        let o = 0;
        for (const page of this.pages) {
          payload.set(page, o);
          o += page.length;
        }
        this.upload = UploadState.IDLE;
        if (crc32(payload) !== this.pending.payloadCrc) {
          return refuse(Why.FLASH);
        }
        this.slots[slot] = { ...empty(), header: this.pending, status: 1, selftest: 1e-5 + 1e-5 * Math.random() };
        this.pages = [];
        return ok();
      }
      case 4: {
        if (request.length !== 2) {
          return refuse(Why.MALFORMED);
        }
        this.settle(ctx.now);
        if (this.upload === UploadState.ERASING) {
          return refuse(Why.FLASH_BUSY);
        }
        if (slot >= MODEL_SLOTS) {
          return refuse(Why.MODEL_FILE);
        }
        if (this.uploadSlot === slot) {
          this.upload = UploadState.IDLE;
        }
        this.slots[slot] = empty();
        return ok();
      }
      default:
        return refuse(Why.MALFORMED);
    }
  }

  private settle(now: number): void {
    if (this.upload === UploadState.ERASING && now >= this.eraseUntil) {
      this.upload = UploadState.WRITING;
      this.erase = ProgressState.DONE;
    }
  }

  private info(slot: number, now: number): Uint8Array {
    this.settle(now);
    const erasing = this.upload === UploadState.ERASING;
    // 同 duck-onboard docs/protocol.md MODELS「回复」：进度（擦除）、上传、这个位置、它的模型、存储、参数
    const b = new Uint8Array(MODEL_INFO_BYTES);
    const v = new DataView(b.buffer);
    const blocks = this.pending ? Math.ceil((256 + this.pending.payloadBytes) / ERASE_BLOCK) : 0;
    const total = this.erase === ProgressState.NONE ? 0 : blocks * ERASE_BLOCK;
    const part = erasing ? Math.min(1, (now - this.eraseFrom) / ERASE_MS) : 1;
    b.set([MODEL_INFO_VERSION, this.erase, 0, this.uploadSlot]);
    v.setUint32(4, Math.floor((part * total) / ERASE_BLOCK) * ERASE_BLOCK, true);
    v.setUint32(8, total, true);
    v.setUint32(12, this.written, true);
    v.setUint32(16, this.upload && this.pending ? this.pending.payloadBytes : 0, true);
    // 在擦的时候片外 Flash 忙，哪个位置的文件头都读不了（固件一样）
    const h = erasing ? null : (this.slots[slot]?.header ?? null);
    b.set([slot, erasing ? SlotState.BUSY : slot >= MODEL_SLOTS ? SlotState.UNREADABLE : h ? SlotState.HAS_MODEL : SlotState.EMPTY], 20);
    if (h) {
      const p = h.params;
      b[22] = p.command;
      b[23] = h.weights;
      v.setUint16(24, h.selftest, true);
      v.setUint32(26, h.payloadBytes, true);
      v.setUint32(30, h.payloadCrc, true);
      v.setUint32(34, h.sha, true);
      b.set(new TextEncoder().encode(h.name).subarray(0, 32), 38);
      b.set([p.trigger, p.flags, p.tilt_deg], 111);
      [p.steps, p.min_steps, p.phase_steps, p.mouth_steps].forEach((n, i) => v.setUint16(114 + 2 * i, n, true));
      v.setFloat32(122, p.leg_alpha, true);
      v.setFloat32(126, p.head_alpha, true);
    }
    const model = this.slots[slot];
    if (model) {
      v.setFloat32(70, model.selftest, true);
      v.setUint32(74, model.uses, true);
      v.setUint32(82, model.done, true);
      v.setUint32(90, model.uses ? 75400 : 0, true); // 读进 SRAM 约 75 ms
    }
    b.set([0xef, 0x40, 0x17, this.slots[WALK_SLOT]!.header ? 3 : 0, WALK_SLOT], 94);
    v.setUint32(99, 3, true);
    v.setUint32(107, 75000, true);
    return b;
  }
}

/** 交给模拟板子的处理器：MODELS 由模拟的片外 Flash 回答，STATUS 里模型的状态也从它来 */
export class FakeModels implements SimHandler {
  readonly opcode = Op.MODELS;
  readonly version = MODEL_INFO_VERSION;
  readonly store: FakeModelStore;

  constructor() {
    this.store = new FakeModelStore();
  }

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    const [status, data] = this.store.handle(payload, { limp: ctx.limp, now: ctx.now });
    // COMMIT 要把整个数据读回 SRAM 核对、跑自检，0.1–0.3 秒才回复；CLEAR 等擦完一个扇区
    return [status, data, payload[0] === 3 ? 200 : payload[0] === 4 ? 50 : 0];
  }

  status() {
    return this.store.statusFields();
  }

  /** 网页当遥控器的模拟要知道的：这个位置的动作怎么跑（时长照参数，不限的当它 2.5 秒站好） */
  slotAction(slot: number): SimAction | null {
    const p = this.store.paramsOf(slot);
    if (!p || isWalkModel(p)) {
      return null;
    }
    return {
      byHand: p.trigger === Trigger.HAND,
      hold: p.command === Command.HOLD,
      ms: p.command === Command.HOLD ? 1000 : p.steps > 0 ? p.steps * 20 : 2500,
    };
  }
}

export const createModelsSim = (): SimHandler[] => [new FakeModels()];

const pattern = (length: number, seed: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + seed + (i >> 8)) & 0xff);

/** 演示和测试用的模型文件：tools/export_model.py --image 的排法，128 字节文件头（格式第 4 版）加数据。内容是假的，格式是对的 */
export function makeModelFile(params: ModelParams, payloadBytes = 1000, name = 'test model'): Uint8Array {
  const payload = pattern(payloadBytes, params.command + 7 * params.trigger + params.steps);
  const h = new Uint8Array(MODEL_HEADER_BYTES);
  const v = new DataView(h.buffer);
  h.set([0x44, 0x4f, 0x4d, 0x46]);
  v.setUint16(4, MODEL_FORMAT_VERSION, true);
  v.setUint16(6, MODEL_HEADER_BYTES, true);
  h[8] = params.command;
  h[9] = 2;
  v.setUint16(10, 8, true);
  v.setUint32(12, payloadBytes, true);
  v.setUint32(16, crc32(payload), true);
  v.setUint32(20, 0xf34e990d, true);
  h.set(new TextEncoder().encode(name).subarray(0, 31), 56);
  h.set([params.trigger, params.flags, params.tilt_deg, 0], 88);
  [params.steps, params.min_steps, params.phase_steps, params.mouth_steps].forEach((n, i) => v.setUint16(92 + 2 * i, n, true));
  v.setFloat32(100, params.leg_alpha, true);
  v.setFloat32(104, params.head_alpha, true);
  v.setUint32(124, crc32(h.subarray(0, 124)), true);
  const file = new Uint8Array(MODEL_HEADER_BYTES + payloadBytes);
  file.set(h);
  file.set(payload, MODEL_HEADER_BYTES);
  return file;
}
