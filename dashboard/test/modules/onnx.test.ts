// 网页上把 ONNX 转成模型文件（src/modules/models/onnx.ts）：和 duck-onboard tools/export_model.py --image 做出来的逐字节相同。
// 从同仓 firmware/policies 读取真实网络，和网页模型库提供的默认镜像逐字节对照。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeOnnx } from '../helpers';
import type { ActionKey } from '../../src/modules/models/library';
import { ACTION_PARAMS, LIBRARY_ACTIONS } from '../../src/modules/models/library';
import { answersOf, answersProblem, paramsOf } from '../../src/modules/models/logic';
import { expm1Det, labelBytes, modelFileOf, readOnnx } from '../../src/modules/models/onnx';
import { Command, ParamFlag, Trigger } from '../../src/modules/models/protocol';

const ONBOARD = resolve(__dirname, '../../../firmware');
const NETWORKS: [string, ActionKey][] = [
  ['walk_ox1120_8000', 'walk'],
  ['pick_ox1120_7500', 'pick'],
  ['roll_ox1119_8000', 'roll'],
  ['getup_ox1123_5750', 'getup'],
  ['sit_ox1119_4999', 'sit'],
  ['excited_ox1120_2250', 'expressive'],
  ['shy_ox1120_2750', 'shy'],
];

describe('和 export_model.py 做出来的逐字节相同', () => {
  for (const [name, action] of NETWORKS) {
    const onnx = resolve(ONBOARD, `policies/${name}.onnx`);
    const bin = resolve(__dirname, `../../public/models/${name.replaceAll('_', '-')}.bin`);
    test(`${name}`, () => {
      const bytes = new Uint8Array(readFileSync(onnx));
      const read = readOnnx(bytes);
      expect(read.problem).toBeNull();
      // models 目标给的名字是"动作 网络名"（cmake/host.cmake）
      const label = `${action === 'expressive' ? 'expressive' : action} ${name}`;
      const sha = new Uint8Array(createHash('sha256').update(bytes).digest());
      const file = modelFileOf(read.net!, ACTION_PARAMS[action], label, sha);
      const want = new Uint8Array(readFileSync(bin));
      expect(file.length).toBe(want.length);
      const first = file.findIndex((b, i) => b !== want[i]);
      expect(first).toBe(-1);
    });
  }
});

describe('读 ONNX：只收固件认的那种网络', () => {
  test('测试用的最小网络（helpers 的 makeOnnx）读得出来', () => {
    const read = readOnnx(makeOnnx());
    expect(read.problem).toBeNull();
    expect(read.net?.layers.map((l) => l.n_out)).toEqual([8, 8, 8, 14]);
  });

  test('不是 ONNX', () => {
    expect(readOnnx(Uint8Array.of(0xff, 0xff, 0xff)).problem).toBe('notOnnx');
    expect(readOnnx(new Uint8Array(0)).problem).toBe('notOnnx');
  });

  // 最小的 protobuf：一个只有节点的图（ModelProto.graph = 7，GraphProto.node = 1，NodeProto.op_type = 4）
  const varint = (n: number) => {
    const out: number[] = [];
    do {
      out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
      n >>>= 7;
    } while (n > 0);
    return out;
  };
  const field = (no: number, body: number[]) => [...varint((no << 3) | 2), ...varint(body.length), ...body];
  const str = (s: string) => [...new TextEncoder().encode(s)];

  test('结构不对：节点不是 Sub、Div、四个 Gemm 夹三个 Elu', () => {
    const graph = field(1, field(4, str('Relu')));
    expect(readOnnx(Uint8Array.from(field(7, graph))).problem).toBe('graph');
  });
});

describe('算 ELU 用的 expm1（只用 + − × ÷，和 Python 一样）', () => {
  test('和 Math.expm1 差不到 1e-15', () => {
    for (const y of [-1e-9, -0.01, -0.3, -0.49, -0.5, -0.7, -1, -2.5, -10, -39, -41]) {
      expect(Math.abs(expm1Det(y) - Math.expm1(y))).toBeLessThan(1e-15);
    }
  });
});

test('名字最多 32 字节，不截断半个字', () => {
  expect(labelBytes('pick pick_ox1120_7500').length).toBe(21);
  const long = labelBytes('自定义动作 一个很长很长很长的网络名字');
  expect(long.length).toBeLessThanOrEqual(32);
  expect(new TextDecoder('utf-8', { fatal: true }).decode(long)).toBeTruthy();
});

describe('一个动作怎么跑：五个问题的答案和文件头里的参数（logic.ts 的 answersOf、paramsOf、answersProblem）', () => {
  const P = ACTION_PARAMS;

  test('模型库里每个动作的参数说成答案再写回去，一样不差；都没有问题', () => {
    for (const action of LIBRARY_ACTIONS) {
      expect(paramsOf(answersOf(P[action])), action).toEqual(P[action]);
      expect(answersProblem(answersOf(P[action])), action).toBeNull();
    }
  });

  test('啄地：拨开关就做、一圈 4 秒、3.6 秒做完、张嘴 1.6 秒、歪过 55° 泄力，装了起身就爬起来', () => {
    expect(answersOf(P.pick)).toMatchObject({ walk: false, start: 'hand', cue: 'clock', clockSeconds: 4, end: 'time', seconds: 3.6, mouthSeconds: 1.6, tilt: 'limpOrGetUp', tiltDeg: 55 });
    // 改做几秒不动一圈几秒（以前改时长会悄悄改相位）
    expect(paramsOf({ ...answersOf(P.pick), seconds: 3.7 })).toMatchObject({ steps: 185, phase_steps: 200 });
  });

  test('前滚翻、起身、坐站：站稳了就算完；至少、最多、膝盖', () => {
    expect(answersOf(P.roll)).toMatchObject({ start: 'hand', cue: 'none', end: 'stood', minSeconds: 1.9, maxSeconds: 5, knees: false, tilt: 'none' });
    expect(answersOf(P.getup)).toMatchObject({ start: 'fall', end: 'stood', maxSeconds: null });
    expect(answersOf(P.sit)).toMatchObject({ start: 'hand', cue: 'hold', end: 'stood', knees: true, tilt: 'limp', tiltDeg: 25 });
    expect(answersOf(P.walk)).toMatchObject({ walk: true, tilt: 'limpOrGetUp', tiltDeg: 25 });
  });

  test('写回参数时照固件的规矩：开关开着一直做只能站稳了算完；不是站稳了就没有至少、膝盖；不像钟表就没有一圈', () => {
    const sit = answersOf(P.sit);
    expect(paramsOf({ ...sit, end: 'time' }).flags & ParamFlag.ENDS_STOOD).toBeTruthy();
    const roll = { ...answersOf(P.roll), end: 'time' as const, seconds: 3, knees: true };
    expect(paramsOf(roll)).toMatchObject({ steps: 150, min_steps: 0 });
    expect(paramsOf(roll).flags & (ParamFlag.ENDS_STOOD | ParamFlag.STOOD_KNEES)).toBe(0);
    expect(paramsOf({ ...answersOf(P.pick), cue: 'none' })).toMatchObject({ command: Command.ZERO, phase_steps: 0 });
    // 摔倒了自己做：只改触发（手动做的都要摇杆先回中，不在参数里）
    expect(paramsOf({ ...answersOf(P.roll), start: 'fall' })).toEqual({ ...P.roll, trigger: Trigger.FALL });
    // 走路只用歪了怎么办和平滑：别的答案不管是什么都不写进去
    expect(paramsOf({ ...answersOf(P.walk), start: 'fall', cue: 'hold', mouthSeconds: 3 })).toEqual(P.walk);
    expect(paramsOf({ ...answersOf(P.walk), tilt: 'none' })).toMatchObject({ flags: 0, tilt_deg: 0 });
  });

  test('板子会拒收的说出来', () => {
    const base = answersOf(P.expressive);
    expect(answersProblem({ ...base, clockSeconds: 0.5 })).toBe('clockTooFast');
    expect(answersProblem({ ...base, seconds: 0 })).toBe('noTime');
    expect(answersProblem({ ...answersOf(P.roll), minSeconds: 6 })).toBe('minOverMax');
    expect(answersProblem({ ...answersOf(P.sit), start: 'fall' })).toBe('holdByFall');
    expect(answersProblem({ ...base, tiltDeg: 90 })).toBe('tilt');
    expect(answersProblem({ ...base, seconds: 2000 })).toBe('tooLong');
    expect(answersProblem({ ...base, legAlpha: 1 })).toBe('smoothing');
    expect(answersProblem({ ...answersOf(P.walk), tiltDeg: 0 })).toBe('tilt');
  });
});
