import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { checkLibraryFile, LIBRARY } from '../../src/modules/models/library';
import type { ModelParams } from '../../src/modules/models/protocol';
import { ACTION_SLOTS, byHand, Command, crc32, decodeModelInfo, isWalkModel, MODEL_FORMAT_VERSION, MODEL_HEADER_BYTES, MODEL_INFO_BYTES, MODEL_INFO_VERSION, MODEL_SLOTS, modelsRequest, parseModelFile, SLOTS, Trigger, WALK_SLOT } from '../../src/modules/models/protocol';
import { makeModelFile, PRESETS } from '../../src/modules/models/sim';
import type { Vector } from '../helpers';
import { bytesOf, fixture } from '../helpers';

const onboard = fixture<{ model_info: Vector[] }>('duck-onboard-vectors.json');

/** 文件头里两个平滑系数是 f32：读回来是 f32 的值 */
const asStored = (p: ModelParams): ModelParams => ({ ...p, leg_alpha: Math.fround(p.leg_alpha), head_alpha: Math.fround(p.head_alpha) });

describe('MODELS', () => {
  test("CRC-32 和 zlib 的一样", () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  test('回复（130 字节）：键和值与 onboard.py decode_model_info() 一样', () => {
    expect(onboard.model_info.length).toBe(5);
    for (const v of onboard.model_info) {
      expect(bytesOf(v)).toHaveLength(130);
      const got = decodeModelInfo(bytesOf(v)) as unknown as Record<string, unknown>;
      expect(Object.keys(got).sort()).toEqual(Object.keys(v.decoded).sort());
      for (const [key, want] of Object.entries(v.decoded)) {
        expect(got[key], key).toEqual(want);
      }
    }
    // 进度的四种都有：没有、在擦、擦完、失败（失败的有原因）
    expect(onboard.model_info.map((v) => decodeModelInfo(bytesOf(v)).progress.state).sort()).toEqual([0, 1, 2, 2, 3]);
    expect(MODEL_INFO_BYTES).toBe(130);
    expect(() => decodeModelInfo(new Uint8Array(MODEL_INFO_BYTES - 1))).toThrow(/bytes/);
    expect(() => decodeModelInfo(new Uint8Array(131))).toThrow(/bytes/); // 上一版的长度，不认
    // 只认版本 7
    expect(onboard.model_info.every((v) => bytesOf(v)[0] === MODEL_INFO_VERSION)).toBe(true);
    const old = bytesOf(onboard.model_info[0]!);
    old[0] = 6;
    expect(() => decodeModelInfo(old)).toThrow(/version 6/);
  });

  test('回复里的参数：偏移 22 是指令，111–129 是参数（文件头 88–107 去掉偏移 91 的 0）', () => {
    const b = new Uint8Array(MODEL_INFO_BYTES);
    const v = new DataView(b.buffer);
    b[0] = MODEL_INFO_VERSION;
    b[22] = Command.HOLD;
    b.set([Trigger.FALL, 0x0f, 25], 111);
    [300, 95, 200, 80].forEach((n, i) => v.setUint16(114 + 2 * i, n, true));
    v.setFloat32(122, 0.25, true);
    v.setFloat32(126, 0.5, true);
    expect(decodeModelInfo(b)).toMatchObject({
      command: Command.HOLD, trigger: Trigger.FALL, flags: 0x0f, tilt_deg: 25, steps: 300, min_steps: 95, phase_steps: 200, mouth_steps: 80, leg_alpha: 0.25, head_alpha: 0.5,
    });
  });

  test('请求的字节', () => {
    expect([...modelsRequest.read(2)]).toEqual([0, 2]);
    const header = new Uint8Array(MODEL_HEADER_BYTES).fill(7);
    const begin = modelsRequest.begin(1, header);
    expect(begin.length).toBe(130);
    expect([begin[0], begin[1], begin[2], begin[129]]).toEqual([1, 1, 7, 7]);
    expect([...modelsRequest.write(0x1234500, Uint8Array.of(9, 8))]).toEqual([2, 0x00, 0x45, 0x23, 0x01, 9, 8]);
    expect([...modelsRequest.commit()]).toEqual([3]);
    // 清空一个位置
    expect([...modelsRequest.clear(14)]).toEqual([4, 14]);
  });

  test('文件检查和 onboard.py 一样', () => {
    const good = parseModelFile(makeModelFile(PRESETS.pick, 1000, 'test pick'));
    expect(good.problem).toBeNull();
    expect([good.weights, good.name, good.payloadBytes, good.sha]).toEqual([2, 'test pick', 1000, 'f34e990d']);
    expect(good.params).toEqual(asStored(PRESETS.pick));
    expect(parseModelFile(new Uint8Array(500)).problem).toBe('notModel');
    const header = makeModelFile(PRESETS.pick);
    header[60]! ^= 1;
    expect(parseModelFile(header).problem).toBe('badHeader');
    const payload = makeModelFile(PRESETS.pick);
    payload[MODEL_HEADER_BYTES + 500]! ^= 1;
    expect(parseModelFile(payload).problem).toBe('badPayload');
    expect(parseModelFile(makeModelFile(PRESETS.pick).subarray(0, MODEL_HEADER_BYTES + 999)).problem).toBe('badPayload');
    // 走路模型也是能装的模型文件
    expect(parseModelFile(makeModelFile(PRESETS.walk)).problem).toBeNull();
    // 格式第 1 版（带种类、没有参数）不认了：CRC 对也是 badHeader
    const v1 = makeModelFile(PRESETS.pick);
    const h = new DataView(v1.buffer, 0, MODEL_HEADER_BYTES);
    h.setUint16(4, MODEL_FORMAT_VERSION - 1, true);
    h.setUint32(124, crc32(v1.subarray(0, 124)), true);
    expect(parseModelFile(v1).problem).toBe('badHeader');
  });
});

describe('模型库', () => {
  const fileOf = (id: string) => new URL(`../../public/models/${id}.bin`, import.meta.url);

  test('public/models 里的文件和模型库记的一样', () => {
    for (const entry of LIBRARY) {
      expect(existsSync(fileOf(entry.id)), entry.id).toBe(true);
      const parsed = checkLibraryFile(entry, new Uint8Array(readFileSync(fileOf(entry.id))));
      expect(parsed.problem, entry.id).toBeNull();
      expect(parsed.name).toBe(entry.name);
      // 文件头里的参数：走路的是走路模型，别的是动作
      expect(isWalkModel(parsed.params!), entry.id).toBe(entry.action === 'walk');
    }
  });

  test('文件和模型库记的不一样时拒绝', () => {
    const entry = LIBRARY[0]!;
    expect(checkLibraryFile(entry, makeModelFile(PRESETS.walk)).problem).toBe('libraryMismatch');
  });

  test('大小、CRC 都对，可走路模型和动作对不上：也拒绝', () => {
    const file = makeModelFile(PRESETS.walk, 1000, 'walk test');
    const { payloadCrc } = parseModelFile(file);
    const entry = { id: 'x', name: 'walk test', bytes: file.length, payloadCrc, sha: 0xf34e990d };
    expect(checkLibraryFile({ ...entry, action: 'walk' }, file).problem).toBeNull();
    expect(checkLibraryFile({ ...entry, action: 'pick' }, file).problem).toBe('libraryMismatch');
    const pick = makeModelFile(PRESETS.pick, 1000, 'pick test');
    expect(checkLibraryFile({ ...entry, action: 'walk', payloadCrc: parseModelFile(pick).payloadCrc }, pick).problem).toBe('libraryMismatch');
  });
});

describe('15 个位置的模型', () => {
  /** 位置 slot 的 MODELS 回复：它的模型的自检误差是 error，用了 7 次 */
  function info(slot: number, error: number) {
    const b = new Uint8Array(MODEL_INFO_BYTES);
    const v = new DataView(b.buffer);
    b[0] = MODEL_INFO_VERSION;
    b[20] = slot;
    v.setFloat32(70, error, true);
    v.setUint32(74, 7, true);
    return decodeModelInfo(b);
  }

  test('位置 0 是走路模型，1–14 放动作', () => {
    expect([MODEL_SLOTS, WALK_SLOT]).toEqual([15, 0]);
    expect(SLOTS).toEqual(Array.from({ length: 15 }, (_, i) => i));
    expect(ACTION_SLOTS).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
  });

  test('自检误差、用了几次在问的那个位置的 MODELS 回复里（偏移 70、74）；能不能用只在 STATUS', () => {
    const r = info(3, 0.25);
    expect([r.slot, r.selftest_error, r.uses]).toEqual([3, 0.25, 7]);
    expect(Object.keys(r).some((k) => k.endsWith('_status'))).toBe(false);
  });

  test('怎么跑写在文件头里：走路模型是指令为摇杆的那个；手动的动作网页能按，摔倒以后的不能', () => {
    expect(Object.entries(PRESETS).filter(([, p]) => isWalkModel(p)).map(([key]) => key)).toEqual(['walk']);
    expect(Object.entries(PRESETS).filter(([, p]) => byHand(p)).map(([key]) => key)).toEqual(['pick', 'roll', 'sit', 'expressive', 'shy', 'giggle', 'sassy', 'proud', 'hmph', 'dance']);
    expect([PRESETS.getup.trigger, PRESETS.sit.command]).toEqual([Trigger.FALL, Command.HOLD]);
  });

  test('六个现成的参数都能写进模型文件、原样读出来', () => {
    for (const [key, params] of Object.entries(PRESETS)) {
      const parsed = parseModelFile(makeModelFile(params, 500, key));
      expect(parsed.problem, key).toBeNull();
      expect(parsed.params, key).toEqual(asStored(params));
    }
  });
});
