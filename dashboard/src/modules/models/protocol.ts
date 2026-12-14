// MODELS：片外 Flash 里的模型，逐字节的表在 duck-onboard docs/protocol.md 的 MODELS 一节，
//
// 模型只有一种：每个模型怎么跑写在它的文件头里（指令、手动还是摔倒以后、做多久……），
// 固件照着做。位置 0 放走路模型（指令是摇杆），1–14 放动作，哪个动作放哪格都行；没有走路模型机器鸭站不起来。
// 板上只有一块模型缓冲区（448 KB），平时放走路模型，做动作时换成那个动作的；一个位置 512 KB。
// 这里只编请求、解回复、检查模型文件；上传的步骤在 flow.ts。

import { Reader } from '../../protocol/bytes';
import { ProtocolError } from '../../protocol/errors';
import type { Progress } from '../../protocol/progress';
import { decodeProgress } from '../../protocol/progress';
import { MODEL_SLOTS, WALK_SLOT } from '../../protocol/status';
import { crc32 } from '../../protocol/crc32';

export { MODEL_SLOTS, WALK_SLOT };

export const MODEL_HEADER_BYTES = 128;
/**
 * 模型文件的格式版本（文件头偏移 4）。2：带参数，没有种类。3：偏移 91 是配哪组声音。
 * 4：偏移 91 是 0，配音是板上的设置（src/protocol/motionCues.ts）。5：没有"开始时摇杆要回中"那一位
 * （手动做的动作都要先回中），别的标志重新编号
 */
export const MODEL_FORMAT_VERSION = 5;
/** WRITE 一次最多写这么多字节，偏移必须是它的整数倍 */
export const MODEL_PAGE = 256;
/** 回复 130 字节：进度（擦除）、上传、问的那个位置、它的模型、存储、参数 */
export const MODEL_INFO_BYTES = 130;
/**
 * 回复的版本（偏移 0）。4：偏移 22 是指令，末尾是参数；多了 CLEAR。5：参数末尾是声音。
 * 6：没有声音了
 */
export const MODEL_INFO_VERSION = 1; // 第一个版本发出去以前都是 1
const MAGIC = [0x44, 0x4f, 0x4d, 0x46]; // DOMF

/** 文件头偏移 8：喂给模型的指令。摇杆的就是走路模型 */
export const Command = { STICKS: 0, ZERO: 1, PHASE: 2, HOLD: 3 } as const;
/** 文件头偏移 88：什么时候做 */
export const Trigger = { HAND: 0, FALL: 1 } as const;
/** 文件头偏移 89 的标志（手动做的动作都要摇杆先回中，不是标志） */
export const ParamFlag = { ENDS_STOOD: 1, STOOD_KNEES: 2, FALL_RULE: 4 } as const;
/** 一拍 20 ms */
export const STEP_MS = 20;

/** 回复偏移 21：这个位置 */
export const SlotState = { EMPTY: 0, HAS_MODEL: 1, BAD_HEADER: 2, BUSY: 3, UNREADABLE: 4 } as const;

/** 读哪几个位置：走路状态机用的全部 */
export const SLOTS: readonly number[] = Array.from({ length: MODEL_SLOTS }, (_, i) => i);
/** 放动作的位置 */
export const ACTION_SLOTS: readonly number[] = SLOTS.filter((slot) => slot !== WALK_SLOT);

/** 一个模型怎么跑（文件头偏移 8 和 88–107，回复里是偏移 22 和 111–129）；键名和 onboard.py 的一样 */
export interface ModelParams {
  command: number;
  trigger: number;
  flags: number;
  /** 倾斜超过多少度松力，0 是不限 */
  tilt_deg: number;
  /** 做多少拍（50 Hz）；0 是不限，站好了才结束 */
  steps: number;
  min_steps: number;
  phase_steps: number;
  mouth_steps: number;
  leg_alpha: number;
  head_alpha: number;
}

/** 这个模型是走路模型（指令是摇杆），只能放位置 0 */
export const isWalkModel = (p: Pick<ModelParams, 'command'>): boolean => p.command === Command.STICKS;
/** 网页的按钮能按的：手动做的动作 */
export const byHand = (p: Pick<ModelParams, 'command' | 'trigger'>): boolean => !isWalkModel(p) && p.trigger === Trigger.HAND;

// ---------- CRC-32（和 zlib 的 crc32 相同） ----------

export { crc32 };

const text = (bytes: Uint8Array): string => {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
};

const paramsAt = (r: Reader, command: number, at: number): ModelParams => ({
  command,
  trigger: r.u8(at),
  flags: r.u8(at + 1),
  tilt_deg: r.u8(at + 2),
  steps: r.u16(at + 3),
  min_steps: r.u16(at + 5),
  phase_steps: r.u16(at + 7),
  mouth_steps: r.u16(at + 9),
  leg_alpha: r.f32(at + 11),
  head_alpha: r.f32(at + 15),
});

// ---------- 模型文件 ----------

/**
 * 发出去之前的检查，和 tools/onboard.py model upload 一样：
 * - notModel：不是 DOMF 开头；badHeader：文件头 CRC 不对，或者不是这一版的格式；badPayload：数据长度或 CRC 不对。
 * 参数说不说得通由板子查（不通的 BEGIN 回 MODEL_HEADER）。
 */
export type ModelFileProblem = 'notModel' | 'badHeader' | 'badPayload';

export interface ModelFile {
  params: ModelParams | null;
  weights: number | null;
  name: string;
  payloadBytes: number;
  payloadCrc: number;
  /** ONNX 文件 sha256 的前 4 个字节，十六进制 */
  sha: string;
  problem: ModelFileProblem | null;
}

export function parseModelFile(bytes: Uint8Array): ModelFile {
  const out: ModelFile = { params: null, weights: null, name: '', payloadBytes: 0, payloadCrc: 0, sha: '', problem: null };
  if (bytes.length <= MODEL_HEADER_BYTES || MAGIC.some((b, i) => bytes[i] !== b)) {
    return { ...out, problem: 'notModel' };
  }
  const header = bytes.subarray(0, MODEL_HEADER_BYTES);
  const r = new Reader(header);
  if (r.u32(124) !== crc32(header.subarray(0, 124)) || r.u16(4) !== MODEL_FORMAT_VERSION) {
    return { ...out, problem: 'badHeader' };
  }
  // 文件头里参数是 88 起，偏移 91 是 0；回复里没有那个 0：这里按文件头的排法读
  const params: ModelParams = {
    command: r.u8(8),
    trigger: r.u8(88),
    flags: r.u8(89),
    tilt_deg: r.u8(90),
    steps: r.u16(92),
    min_steps: r.u16(94),
    phase_steps: r.u16(96),
    mouth_steps: r.u16(98),
    leg_alpha: r.f32(100),
    head_alpha: r.f32(104),
  };
  const payload = bytes.subarray(MODEL_HEADER_BYTES);
  const parsed: ModelFile = {
    ...out,
    params,
    weights: r.u8(9),
    name: text(header.subarray(56, 88)),
    payloadBytes: r.u32(12),
    payloadCrc: r.u32(16),
    sha: r.u32(20).toString(16).padStart(8, '0'),
  };
  if (parsed.payloadBytes !== payload.length || crc32(payload) !== parsed.payloadCrc) {
    return { ...parsed, problem: 'badPayload' };
  }
  return parsed;
}

// ---------- 请求 ----------

const Cmd = { READ: 0, BEGIN: 1, WRITE: 2, COMMIT: 3, CLEAR: 4 } as const;

export const modelsRequest = {
  read: (slot: number) => Uint8Array.of(Cmd.READ, slot),
  /** header：模型文件的前 128 字节 */
  begin: (slot: number, header: Uint8Array) => {
    const out = new Uint8Array(2 + MODEL_HEADER_BYTES);
    out[0] = Cmd.BEGIN;
    out[1] = slot;
    out.set(header.subarray(0, MODEL_HEADER_BYTES), 2);
    return out;
  },
  /** offset：数据里的偏移（不算文件头），256 的倍数；data：1–256 字节 */
  write: (offset: number, data: Uint8Array) => {
    const out = new Uint8Array(5 + data.length);
    out[0] = Cmd.WRITE;
    new DataView(out.buffer).setUint32(1, offset >>> 0, true);
    out.set(data, 5);
    return out;
  },
  commit: () => Uint8Array.of(Cmd.COMMIT),
  /** 清空一个位置（擦掉文件头所在的 4 KB，最多 0.4 秒才回） */
  clear: (slot: number) => Uint8Array.of(Cmd.CLEAR, slot),
};

// ---------- 回复 ----------

/** 键名和值与 duck-onboard tools/onboard.py 的 decode_model_info() 一样 */
export interface ModelInfo extends ModelParams {
  version: number;
  /** 偏移 0–11：最近一次 BEGIN 开始的擦除。which 是在装的位置，done、total 是字节；失败时 why 是原因 */
  progress: Progress;
  /** 已经写了多少字节 */
  written: number;
  /** 这次上传一共多少字节；0 是没有在上传（没开始过，或者已经结束了） */
  upload_bytes: number;
  /** 问的那个位置 */
  slot: number;
  slot_state: number;
  /** 文件头的字段和参数只在 slot_state 是 1 时有意义 */
  weights: number;
  selftest_count: number;
  payload_bytes: number;
  payload_crc: number;
  onnx_sha: number;
  name: string;
  /** 这个位置的模型（位置 0–14；别的位置全是 0）：自检误差，rad，负数是没做或没过 */
  selftest_error: number;
  /** 要用它的次数（走路中拨开关、按网页的按钮、摔倒以后；走路模型是每次站起前、每个动作做完接着走之前） */
  uses: number;
  /** 要用时没准备好的次数 */
  not_ready: number;
  /** 做完交回走路的次数 */
  done: number;
  /** 到时长还倾斜超过 25° 的次数 */
  timeouts: number;
  /** 最近一次准备用了多久，微秒 */
  prepare_us: number;
  jedec0: number;
  jedec1: number;
  jedec2: number;
  /** SRAM 缓冲区里：0 不在，1 正在读回，2 正在核对，3 在 */
  holds: number;
  resident_slot: number;
  loads: number;
  load_failures: number;
  /** 最近一次读进 SRAM 加核对，微秒 */
  read_us: number;
}

export function decodeModelInfo(bytes: Uint8Array): ModelInfo {
  if (bytes.length !== MODEL_INFO_BYTES) {
    throw new ProtocolError(`MODELS reply is ${bytes.length} bytes, expected ${MODEL_INFO_BYTES}`);
  }
  const r = new Reader(bytes);
  if (r.u8(0) !== MODEL_INFO_VERSION) {
    throw new ProtocolError(`MODELS reply is version ${r.u8(0)}, expected ${MODEL_INFO_VERSION}`);
  }
  return {
    version: r.u8(0),
    progress: decodeProgress(bytes),
    written: r.u32(12),
    upload_bytes: r.u32(16),
    slot: r.u8(20),
    slot_state: r.u8(21),
    weights: r.u8(23),
    selftest_count: r.u16(24),
    payload_bytes: r.u32(26),
    payload_crc: r.u32(30),
    onnx_sha: r.u32(34),
    name: text(bytes.subarray(38, 70)),
    selftest_error: r.f32(70),
    uses: r.u32(74),
    not_ready: r.u32(78),
    done: r.u32(82),
    timeouts: r.u32(86),
    prepare_us: r.u32(90),
    jedec0: r.u8(94),
    jedec1: r.u8(95),
    jedec2: r.u8(96),
    holds: r.u8(97),
    resident_slot: r.u8(98),
    loads: r.u32(99),
    load_failures: r.u32(103),
    read_us: r.u32(107),
    ...paramsAt(r, r.u8(22), 111),
  };
}
