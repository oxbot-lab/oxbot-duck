// 在网页上把用户自己训练的 ONNX 转成机器鸭的模型文件，照 duck-onboard tools/export_model.py --image
// 一步一步做：读出网络、量化成 int8-g32、算自检的输入和期望输出、按 docs/protocol.md MODELS「模型文件」的排法打包。
// 每一步只用 IEEE 双精度的 + − × ÷ 和 float32 舍入，所以和 Python 的工具做出来逐字节相同（test/modules/onnx.test.ts 拿真的网络核对）。
// 纯函数，不碰浏览器（sha256 由调用的地方算好传进来）。

import { crc32 } from '../../protocol/crc32';
import type { ModelParams } from './protocol';
import { MODEL_FORMAT_VERSION, MODEL_HEADER_BYTES } from './protocol';

/** 固件收的网络（duck-onboard include/policy.h）：61 个观测、14 个输出、4 层全连接、每层最宽 512 */
export const NET_OBS = 61;
export const NET_ACTIONS = 14;
export const NET_LAYERS = 4;
export const NET_MAX_WIDTH = 512;
/** 数据最多这么大：板上的模型缓冲区（448 KB） */
export const MAX_PAYLOAD = 448 * 1024;
const GROUP = 32; // int8-g32：每 32 个输入一个缩放系数
const WEIGHTS_INT8_G32 = 2; // policy_weights_t
const INPUT_STEPS = 32767; // src/control/policy.c 的 INPUT_STEPS
const SELFTESTS = 8;
const SELFTEST_SEED = 20261020;
const LN2 = 0.6931471805599453;
const OPS = ['Sub', 'Div', 'Gemm', 'Elu', 'Gemm', 'Elu', 'Gemm', 'Elu', 'Gemm'];
const f32 = Math.fround;

// ---------- 读 ONNX（只读用得到的几样：图里的节点、常量） ----------

/** 网络不能用的原因：读不了、结构不是固件认的那种、大小不对 */
export type OnnxProblem = 'notOnnx' | 'graph' | 'attributes' | 'shape' | 'tooWide' | 'tooBig';

export interface OnnxNet {
  mean: Float32Array;
  div: Float32Array;
  /** 每层的权重（out × in，按行）和偏置 */
  layers: { w: Float32Array; b: Float32Array; n_in: number; n_out: number }[];
}

type Field = { field: number; wire: number; int: number; bytes: Uint8Array | null; fixed: number };

/** protobuf 的一层：每个字段的编号、类型和值（长度前缀的给字节，varint 给数，fixed32 给原始的 4 字节） */
function fieldsOf(bytes: Uint8Array): Field[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Field[] = [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; ++i) {
      if (at >= bytes.length) {
        throw new Error('truncated');
      }
      const b = bytes[at++]!;
      value += (b & 0x7f) * scale;
      scale *= 128;
      if (!(b & 0x80)) {
        return value;
      }
    }
    throw new Error('bad varint');
  };
  while (at < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      out.push({ field, wire, int: varint(), bytes: null, fixed: 0 });
    } else if (wire === 2) {
      const n = varint();
      if (at + n > bytes.length) {
        throw new Error('truncated');
      }
      out.push({ field, wire, int: 0, bytes: bytes.subarray(at, at + n), fixed: 0 });
      at += n;
    } else if (wire === 5) {
      if (at + 4 > bytes.length) {
        throw new Error('truncated');
      }
      out.push({ field, wire, int: 0, bytes: null, fixed: view.getFloat32(at, true) });
      at += 4;
    } else if (wire === 1) {
      at += 8;
    } else {
      throw new Error(`wire type ${wire}`);
    }
  }
  return out;
}

const text = (bytes: Uint8Array | null): string => (bytes ? new TextDecoder().decode(bytes) : '');

/** TensorProto：形状和 float32 数据（raw_data 或 float_data）；不是 float32 的是 null */
function tensorOf(bytes: Uint8Array): { name: string; dims: number[]; data: Float32Array } | null {
  let name = '';
  let type = 0;
  const dims: number[] = [];
  let raw: Uint8Array | null = null;
  const floats: number[] = [];
  for (const f of fieldsOf(bytes)) {
    if (f.field === 1 && f.wire === 0) {
      dims.push(f.int);
    } else if (f.field === 1 && f.wire === 2 && f.bytes) {
      for (const d of fieldsOfPackedVarints(f.bytes)) {
        dims.push(d);
      }
    } else if (f.field === 2) {
      type = f.int;
    } else if (f.field === 4 && f.wire === 5) {
      floats.push(f.fixed);
    } else if (f.field === 4 && f.wire === 2 && f.bytes) {
      const v = new DataView(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength);
      for (let i = 0; i + 4 <= f.bytes.length; i += 4) {
        floats.push(v.getFloat32(i, true));
      }
    } else if (f.field === 8) {
      name = text(f.bytes);
    } else if (f.field === 9) {
      raw = f.bytes;
    }
  }
  if (type !== 1) {
    return null;
  }
  let data: Float32Array;
  if (raw) {
    const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    data = Float32Array.from({ length: raw.length >> 2 }, (_, i) => v.getFloat32(4 * i, true));
  } else {
    data = Float32Array.from(floats);
  }
  return { name, dims, data };
}

function fieldsOfPackedVarints(bytes: Uint8Array): number[] {
  const out: number[] = [];
  let value = 0;
  let scale = 1;
  for (const b of bytes) {
    value += (b & 0x7f) * scale;
    scale *= 128;
    if (!(b & 0x80)) {
      out.push(value);
      value = 0;
      scale = 1;
    }
  }
  return out;
}

interface NodeInfo {
  op: string;
  inputs: string[];
  attrs: Record<string, number>;
}

function nodeOf(bytes: Uint8Array): NodeInfo {
  const node: NodeInfo = { op: '', inputs: [], attrs: {} };
  for (const f of fieldsOf(bytes)) {
    if (f.field === 1) {
      node.inputs.push(text(f.bytes));
    } else if (f.field === 4) {
      node.op = text(f.bytes);
    } else if (f.field === 5 && f.bytes) {
      let name = '';
      let value: number | null = null;
      for (const a of fieldsOf(f.bytes)) {
        if (a.field === 1) {
          name = text(a.bytes);
        } else if (a.field === 2 && a.wire === 5) {
          value = a.fixed;
        } else if (a.field === 3 && a.wire === 0) {
          value = a.int;
        }
      }
      if (value !== null) {
        node.attrs[name] = value;
      }
    }
  }
  return node;
}

/**
 * 读出网络，只收固件认的那一种（和 export_model.py 的 load 一样）：Sub（减均值）、Div（除以除数），然后四个 Gemm（transB），
 * 中间三个 Elu（alpha 1）；61 进、14 出、每层不超过 512。别的结构不猜，直接说不行。
 */
export function readOnnx(bytes: Uint8Array): { net: OnnxNet; problem: null } | { net: null; problem: OnnxProblem } {
  let graph: Uint8Array | null = null;
  try {
    for (const f of fieldsOf(bytes)) {
      if (f.field === 7 && f.bytes) {
        graph = f.bytes;
      }
    }
  } catch {
    return { net: null, problem: 'notOnnx' };
  }
  if (!graph) {
    return { net: null, problem: 'notOnnx' };
  }
  const nodes: NodeInfo[] = [];
  const init = new Map<string, Float32Array>();
  try {
    for (const f of fieldsOf(graph)) {
      if (f.field === 1 && f.bytes) {
        nodes.push(nodeOf(f.bytes));
      } else if (f.field === 5 && f.bytes) {
        const t = tensorOf(f.bytes);
        if (t) {
          init.set(t.name, t.data);
        }
      }
    }
  } catch {
    return { net: null, problem: 'notOnnx' };
  }
  if (nodes.length !== OPS.length || nodes.some((n, i) => n.op !== OPS[i])) {
    return { net: null, problem: 'graph' };
  }
  const mean = init.get(nodes[0]!.inputs[1] ?? '');
  const div = init.get(nodes[1]!.inputs[1] ?? '');
  if (!mean || !div) {
    return { net: null, problem: 'graph' };
  }
  const layers: OnnxNet['layers'] = [];
  let width = mean.length;
  for (const node of nodes.slice(2)) {
    const a = node.attrs;
    if (node.op === 'Elu') {
      if ((a.alpha ?? 1) !== 1) {
        return { net: null, problem: 'attributes' };
      }
      continue;
    }
    if ((a.alpha ?? 1) !== 1 || (a.beta ?? 1) !== 1 || (a.transA ?? 0) !== 0 || (a.transB ?? 0) !== 1) {
      return { net: null, problem: 'attributes' };
    }
    const w = init.get(node.inputs[1] ?? '');
    const b = init.get(node.inputs[2] ?? '');
    if (!w || !b || w.length !== b.length * width) {
      return { net: null, problem: 'shape' };
    }
    layers.push({ w, b, n_in: width, n_out: b.length });
    width = b.length;
  }
  if (mean.length !== NET_OBS || div.length !== NET_OBS || width !== NET_ACTIONS) {
    return { net: null, problem: 'shape' };
  }
  if (layers.some((l) => l.n_out > NET_MAX_WIDTH)) {
    return { net: null, problem: 'tooWide' };
  }
  const net = { mean, div, layers };
  return payloadBytes(net) > MAX_PAYLOAD ? { net: null, problem: 'tooBig' } : { net, problem: null };
}

// ---------- 量化（int8-g32）、自检、打包 ----------

const stride = (n_in: number): number => Math.ceil(n_in / GROUP) * GROUP;
const align16 = (n: number): number => (n + 15) & ~15;

/** 数据部分有多大：均值、除数，每层的权重、缩放系数、偏置，自检的输入和期望输出，各自补齐到 16 字节 */
export function payloadBytes(net: OnnxNet): number {
  let n = align16(4 * NET_OBS) * 2;
  for (const l of net.layers) {
    const s = stride(l.n_in);
    n += align16(l.n_out * s) + align16(4 * l.n_out * (s / GROUP)) + align16(4 * l.n_out);
  }
  return n + align16(4 * SELFTESTS * NET_OBS) + align16(4 * SELFTESTS * NET_ACTIONS);
}

/** numpy 的 round：一半的时候取偶数 */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  return d < 0.5 ? f : d > 0.5 ? f + 1 : f % 2 === 0 ? f : f + 1;
}

interface Quantized {
  q: Int8Array; // out × stride，按行
  scale: Float32Array; // out × (stride / 32)
  b: Float32Array;
  n_in: number;
  n_out: number;
  stride: number;
}

/** 每 32 个输入一个缩放系数：这 32 个里最大的绝对值 / 127（float32），全是 0 的用 1；权重除以它四舍六入成 int8 */
function quantize(l: OnnxNet['layers'][number]): Quantized {
  const s = stride(l.n_in);
  const groups = s / GROUP;
  const q = new Int8Array(l.n_out * s);
  const scale = new Float32Array(l.n_out * groups);
  for (let r = 0; r < l.n_out; ++r) {
    for (let g = 0; g < groups; ++g) {
      let peak = 0;
      for (let t = 0; t < GROUP; ++t) {
        const c = g * GROUP + t;
        const w = c < l.n_in ? l.w[r * l.n_in + c]! : 0;
        peak = Math.max(peak, Math.abs(w));
      }
      let sc = f32(peak / 127);
      if (sc === 0) {
        sc = 1;
      }
      scale[r * groups + g] = sc;
      for (let t = 0; t < GROUP; ++t) {
        const c = g * GROUP + t;
        const w = c < l.n_in ? l.w[r * l.n_in + c]! : 0;
        q[r * s + c] = Math.max(-127, Math.min(127, roundHalfEven(f32(w / sc))));
      }
    }
  }
  return { q, scale, b: l.b, n_in: l.n_in, n_out: l.n_out, stride: s };
}

/** 每 4 个输入按 w0 w2 w1 w3 排（固件 src/control/policy.c 的 SXTB16 成对取） */
function interleave(q: Int8Array): Int8Array {
  const out = new Int8Array(q.length);
  for (let i = 0; i < q.length; i += 4) {
    out[i] = q[i]!;
    out[i + 1] = q[i + 2]!;
    out[i + 2] = q[i + 1]!;
    out[i + 3] = q[i + 3]!;
  }
  return out;
}

/** 自检的输入：均值 + 除数 × z，z 是四个 [0, 1) 均匀数之和减 2 再乘根号 3，均匀数来自 32 位 xorshift（export_model.py 的 selftest_inputs） */
function selftestInputs(net: OnnxNet): Float32Array {
  let x = SELFTEST_SEED;
  const out = new Float32Array(SELFTESTS * NET_OBS);
  for (let i = 0; i < SELFTESTS; ++i) {
    for (let j = 0; j < NET_OBS; ++j) {
      let z = 0;
      for (let k = 0; k < 4; ++k) {
        x = (x ^ (x << 13)) >>> 0;
        x = (x ^ (x >>> 17)) >>> 0;
        x = (x ^ (x << 5)) >>> 0;
        z += x / 4294967296;
      }
      out[i * NET_OBS + j] = f32(net.mean[j]! + net.div[j]! * ((z - 2) * 1.7320508075688772));
    }
  }
  return out;
}

/** first + y + y²/2! + …，小的先加（export_model.py 的 series） */
function series(first: number, y: number, terms: number): number {
  const parts: number[] = [];
  let t = 1;
  for (let k = 1; k <= terms; ++k) {
    t = (t * y) / k;
    parts.push(t);
  }
  let total = 0;
  for (let k = parts.length - 1; k >= 0; --k) {
    total += parts[k]!;
  }
  return first + total;
}

/** y < 0 时的 e^y − 1（ELU），只用 + − × ÷（export_model.py 的 expm1_det） */
export function expm1Det(y: number): number {
  if (y > -0.5) {
    return series(0, y, 25);
  }
  if (y < -40) {
    return -1;
  }
  const k = Math.floor(y / LN2 + 0.5);
  let e = series(1, y - k * LN2, 25);
  for (let i = 0; i < -k; ++i) {
    e /= 2;
  }
  return e - 1;
}

/**
 * 板子一步一步怎么算（export_model.py 的 reference_int8）：float32 归一化，每层输入换成 int16，int8 × int16 按组求和，
 * 乘缩放系数（double，一组一组按顺序加），乘输入的步长、加偏置，中间几层过 ELU。返回每个自检输入的 14 个输出（float32）。
 */
function referenceInt8(obs: Float32Array, net: OnnxNet, layers: Quantized[]): Float32Array {
  const out = new Float32Array(SELFTESTS * NET_ACTIONS);
  for (let n = 0; n < SELFTESTS; ++n) {
    let x = Float32Array.from({ length: NET_OBS }, (_, j) => f32(f32(obs[n * NET_OBS + j]! - net.mean[j]!) / net.div[j]!));
    let y = new Float64Array(0);
    layers.forEach((l, k) => {
      let peak = 0;
      for (let i = 0; i < l.n_in; ++i) {
        peak = Math.max(peak, Math.abs(x[i]!));
      }
      const step = peak > 0 ? f32(peak / INPUT_STEPS) : 1;
      const xq = new Float64Array(l.stride);
      for (let i = 0; i < l.n_in; ++i) {
        const v = f32(x[i]! / step);
        xq[i] = v >= 0 ? Math.floor(f32(v + 0.5)) : -Math.floor(f32(0.5 - v));
      }
      const groups = l.stride / GROUP;
      y = new Float64Array(l.n_out);
      for (let r = 0; r < l.n_out; ++r) {
        let acc = 0;
        for (let g = 0; g < groups; ++g) {
          let sum = 0;
          for (let t = 0; t < GROUP; ++t) {
            sum += l.q[r * l.stride + g * GROUP + t]! * xq[g * GROUP + t]!;
          }
          acc += sum * l.scale[r * groups + g]!;
        }
        let v = acc * step + l.b[r]!;
        if (k + 1 < layers.length && v < 0) {
          v = expm1Det(v);
        }
        y[r] = v;
      }
      x = Float32Array.from(y, (v) => f32(v));
    });
    for (let j = 0; j < NET_ACTIONS; ++j) {
      out[n * NET_ACTIONS + j] = f32(y[j]!);
    }
  }
  return out;
}

/** 模型文件：128 字节的文件头加数据（docs/protocol.md MODELS「模型文件」，格式第 2 版）。label 是显示用的名字，最多 32 字节 */
export function modelFileOf(net: OnnxNet, params: ModelParams, label: string, onnxSha256: Uint8Array): Uint8Array {
  const layers = net.layers.map(quantize);
  const obs = selftestInputs(net);
  const expected = referenceInt8(obs, net, layers);
  const parts: Uint8Array[] = [];
  const floats = (a: ArrayLike<number>) => {
    const b = new Uint8Array(align16(4 * a.length));
    const v = new DataView(b.buffer);
    for (let i = 0; i < a.length; ++i) {
      v.setFloat32(4 * i, a[i]!, true);
    }
    parts.push(b);
  };
  const bytes = (a: Int8Array) => {
    const b = new Uint8Array(align16(a.length));
    b.set(new Uint8Array(a.buffer, a.byteOffset, a.length));
    parts.push(b);
  };
  floats(net.mean);
  floats(net.div);
  for (const l of layers) {
    bytes(interleave(l.q));
    floats(l.scale);
    floats(l.b);
  }
  floats(obs);
  floats(expected);
  const payload = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (payload.set(p, at), at + p.length), 0);

  const h = new Uint8Array(MODEL_HEADER_BYTES);
  const v = new DataView(h.buffer);
  h.set([0x44, 0x4f, 0x4d, 0x46]); // DOMF
  v.setUint16(4, MODEL_FORMAT_VERSION, true);
  v.setUint16(6, MODEL_HEADER_BYTES, true);
  h[8] = params.command;
  h[9] = WEIGHTS_INT8_G32;
  v.setUint16(10, SELFTESTS, true);
  v.setUint32(12, payload.length, true);
  v.setUint32(16, crc32(payload), true);
  v.setUint32(20, (onnxSha256[0]! << 24 | onnxSha256[1]! << 16 | onnxSha256[2]! << 8 | onnxSha256[3]!) >>> 0, true);
  layers.forEach((l, k) => [l.n_in, l.n_out, l.stride, GROUP].forEach((n, j) => v.setUint16(24 + 8 * k + 2 * j, n, true)));
  h.set(labelBytes(label), 56);
  h.set([params.trigger, params.flags, params.tilt_deg, 0], 88); // 偏移 91 是 0
  [params.steps, params.min_steps, params.phase_steps, params.mouth_steps].forEach((n, i) => v.setUint16(92 + 2 * i, n, true));
  v.setFloat32(100, params.leg_alpha, true);
  v.setFloat32(104, params.head_alpha, true);
  v.setUint32(124, crc32(h.subarray(0, 124)), true);
  const file = new Uint8Array(MODEL_HEADER_BYTES + payload.length);
  file.set(h);
  file.set(payload, MODEL_HEADER_BYTES);
  return file;
}

/** 名字的 UTF-8，最多 32 字节，不截断半个字 */
export function labelBytes(label: string): Uint8Array {
  const enc = new TextEncoder();
  let out = enc.encode(label);
  let chars = [...label];
  while (out.length > 32 && chars.length > 0) {
    chars = chars.slice(0, -1);
    out = enc.encode(chars.join(''));
  }
  return out;
}
