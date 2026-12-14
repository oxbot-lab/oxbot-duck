// 模型页：每个位置那一行怎么显示、"安装 / 更新"装什么装到哪（logic.ts），从模型库装、清空位置（store.ts）。

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { LibraryEntry } from '../../src/modules/models/library';
import { ACTION_PARAMS, displayName, entriesOf, LIBRARY, LIBRARY_ACTIONS, libraryEntryFor } from '../../src/modules/models/library';
import {
  addable,
  firstFreeSlot,
  listedActionSlots,
  libraryActionOf,
  libraryPick,
  libraryUpdates,
  modelLabel,
  outcomeToShow,
  paramsSummary,
  slotName,
  slotRow,
} from '../../src/modules/models/logic';
import type { ModelInfo } from '../../src/modules/models/protocol';
import { Command, parseModelFile, SlotState, SLOTS, Trigger } from '../../src/modules/models/protocol';
import { makeModelFile, PRESETS } from '../../src/modules/models/sim';
import { clearSlot, installFromLibrary, installLibrary, useModels } from '../../src/modules/models/store';
import type { DuckConnection } from '../../src/services';
import { ClosedError } from '../../src/protocol/errors';
import type { DuckStatus } from '../../src/protocol/status';

const status = (model_status: number[]) => ({ model_status }) as DuckStatus;
const info = (i: Partial<ModelInfo>) => ({ slot_state: SlotState.HAS_MODEL, resident_slot: 0, holds: 3, ...i }) as ModelInfo;
/** 位置 slot 装着模型库里的 entry（走路的指令是摇杆，动作的不是） */
const lib = (entry: LibraryEntry, slot: number) =>
  info({ slot, payload_crc: entry.payloadCrc, onnx_sha: entry.sha, name: entry.name, ...ACTION_PARAMS[entry.action] });
const empty = (slot: number) => info({ slot, slot_state: SlotState.EMPTY });
/** 15 个位置都读到了，都空着；over 里的换掉 */
const board = (over: Record<number, ModelInfo> = {}): Partial<Record<number, ModelInfo>> => ({
  ...Object.fromEntries(SLOTS.map((slot) => [slot, empty(slot)])),
  ...over,
});
const latest = (action: LibraryEntry['action']) => entriesOf(action)[0]!;

describe('每个位置那一行（logic.ts）', () => {
  const live = [1, 1, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2];

  test('状态只看 STATUS 里这个位置的那半个字节，自检误差看这个位置的 MODELS 回复', () => {
    expect(slotRow(2, status(live), info({ slot: 2, selftest_error: 3.6e-5 }))).toEqual({ state: 0, selftestError: 3.6e-5 });
    expect(slotRow(14, status(live), undefined)).toEqual({ state: 2, selftestError: null });
    expect(slotRow(3, status(live), info({ slot: 3, selftest_error: 2e-5 }))).toEqual({ state: 3, selftestError: 2e-5 });
  });

  test('还没读到 STATUS：状态不知道，自检误差照样显示', () => {
    expect(slotRow(1, null, info({ slot: 1, selftest_error: 2e-5 }))).toEqual({ state: undefined, selftestError: 2e-5 });
  });

  test('走路模型那一行和别的一样：位置 0', () => {
    expect(slotRow(0, status(live), info({ slot: 0, selftest_error: 2.4e-7 }))).toEqual({ state: 1, selftestError: 2.4e-7 });
    expect(slotRow(0, status([0, ...live.slice(1)]), empty(0))).toEqual({ state: 0, selftestError: null });
  });

  test('自检误差只在位置里有模型、误差不是负数、回复是这个位置的时显示', () => {
    expect(slotRow(1, null, info({ slot: 1, selftest_error: 2e-5 })).selftestError).toBe(2e-5);
    expect(slotRow(1, null, info({ slot: 1, selftest_error: -1 })).selftestError).toBeNull();
    expect(slotRow(1, null, info({ slot: 1, slot_state: SlotState.EMPTY, selftest_error: 2e-5 })).selftestError).toBeNull();
    expect(slotRow(1, null, info({ slot: 3, selftest_error: 2e-5 })).selftestError).toBeNull(); // 别的位置的
  });

  test('"现在的模型"：读着、没读到、空位置、模型库里的、有名字、没名字', () => {
    expect(modelLabel(undefined, true)).toEqual({ kind: 'loading' });
    expect(modelLabel(undefined, false)).toEqual({ kind: 'unknown' });
    expect(modelLabel(empty(4), false)).toEqual({ kind: 'slot', slotState: SlotState.EMPTY });
    expect(modelLabel(lib(latest('sit'), 4), false)).toEqual({ kind: 'library', entry: latest('sit') });
    expect(modelLabel(info({ name: 'sit my_sit', command: Command.HOLD, payload_crc: 1 }), false)).toEqual({ kind: 'named', name: 'sit my_sit' });
    expect(modelLabel(info({ name: '', command: Command.HOLD, payload_crc: 1 }), false)).toEqual({ kind: 'unnamed' });
  });

  test('上一次的结果：只在同一次连接上显示；"连接断开了"连上以后照样显示', () => {
    const ok = { ok: true, title: 't', slot: 1, seconds: 1, status: 1, selftestError: 0, sessionId: 1 } as const;
    const closed = { ok: false, title: 't', slot: 1, code: 'closed', reason: null, offset: null, detail: '', sessionId: 1 } as const;
    expect(outcomeToShow(ok, 1)).toBe(ok);
    expect(outcomeToShow(ok, 2)).toBeNull();
    expect(outcomeToShow(closed, 2)).toBe(closed);
    expect(outcomeToShow(null, 1)).toBeNull();
  });

  test('怎么跑（文件头里的参数）：走路、摔倒以后、按住、做多久、站好才结束', () => {
    expect(paramsSummary(PRESETS.walk)).toEqual({ kind: 'walk' });
    expect(paramsSummary(PRESETS.getup)).toEqual({ kind: 'fall' });
    expect(paramsSummary(PRESETS.sit)).toEqual({ kind: 'hold' });
    expect(paramsSummary(PRESETS.pick)).toEqual({ kind: 'timed', seconds: 3.6, stood: false });
    expect(paramsSummary(PRESETS.roll)).toEqual({ kind: 'timed', seconds: 5, stood: true });
    expect(paramsSummary(PRESETS.expressive)).toEqual({ kind: 'timed', seconds: 3, stood: false });
    expect(paramsSummary({ ...PRESETS.roll, steps: 0 })).toEqual({ kind: 'untilStood' });
    // 摔倒以后的动作就算是按住的指令也说"摔倒以后"
    expect(paramsSummary({ ...PRESETS.sit, trigger: Trigger.FALL })).toEqual({ kind: 'fall' });
  });

  test('一个位置叫什么：模型库里的叫它的动作，别的叫文件头里的名字（去掉开头那个词），没名字的按位置号', () => {
    expect(slotName(lib(latest('roll'), 6), 6)).toEqual({ kind: 'action', action: 'roll' });
    expect(slotName(lib(latest('getup'), 3), 3)).toEqual({ kind: 'action', action: 'getup' });
    expect(slotName(info({ slot: 7, name: 'wave wave_ox_1000', payload_crc: 1 }), 7)).toEqual({ kind: 'name', name: 'wave_ox_1000' });
    expect(slotName(info({ slot: 7, name: 'wave', payload_crc: 1 }), 7)).toEqual({ kind: 'name', name: 'wave' });
    expect(slotName(info({ slot: 7, name: '', payload_crc: 1 }), 7)).toEqual({ kind: 'slot', slot: 7 });
    expect(slotName(info({ slot: 7, slot_state: SlotState.EMPTY, name: 'wave wave_ox_1000' }), 7)).toEqual({ kind: 'slot', slot: 7 });
    expect(slotName(undefined, 9)).toEqual({ kind: 'slot', slot: 9 });
  });
});

describe('模型库：一个动作可以有好几个模型', () => {
  test('按动作分组，最新的排在最前面；现在每个动作一个', () => {
    expect(LIBRARY_ACTIONS).toEqual(['walk', 'pick', 'roll', 'getup', 'sit', 'expressive', 'shy', 'giggle', 'sassy', 'proud', 'hmph', 'dance']);
    expect(entriesOf('getup').map((e) => e.id)).toEqual(['getup-ox1123-5750']);
    expect(entriesOf('proud').map((e) => e.id)).toEqual(['proud-ox1129-2999']);
    expect(entriesOf('walk').map((e) => e.id)).toEqual(['walk-ox1120-8000']);
    // 每个动作在模型库里至少有一个
    for (const action of LIBRARY_ACTIONS) {
      expect(entriesOf(action).length, action).toBeGreaterThan(0);
    }
    // id 和校验码都不重复：板上装的是哪一个按校验码认
    expect(new Set(LIBRARY.map((e) => e.id)).size).toBe(LIBRARY.length);
    expect(new Set(LIBRARY.map((e) => e.payloadCrc)).size).toBe(LIBRARY.length);
  });

  test('给人看的名字是文件头里的名字去掉开头的动作', () => {
    expect(LIBRARY.map(displayName)).toEqual([
      'walk_ox1120_8000', 'pick_ox1120_7500', 'roll_ox1119_8000', 'getup_ox1123_5750', 'sit_ox1119_4999', 'excited_ox1120_2250', 'shy_ox1120_2750',
      'giggle_ox1126_2999', 'sassy_ox1125_2750', 'proud_ox1129_2999', 'hmph_ox1128_2999', 'tremendous70_ox1128_6999',
    ]);
  });

  test('板上装的是哪一个按校验码和是不是走路模型认：不在库里的认不出', () => {
    const second = latest('getup');
    expect(libraryEntryFor(lib(second, 3))).toBe(second);
    expect(libraryActionOf(lib(second, 3))).toBe('getup');
    expect(libraryEntryFor(info({ command: Command.ZERO, payload_crc: 0x12345678 }))).toBeNull();
    expect(libraryEntryFor(info({ command: Command.ZERO, payload_crc: second.payloadCrc, slot_state: SlotState.EMPTY }))).toBeNull();
    // 校验码一样、指令是摇杆（走路模型）：不是这个起身
    expect(libraryEntryFor(info({ command: Command.STICKS, payload_crc: second.payloadCrc }))).toBeNull();
    expect(libraryEntryFor(lib(latest('walk'), 0))).toBe(latest('walk'));
    expect(libraryActionOf(undefined)).toBeNull();
    // 网络一样、参数改过（改好文件头再装一次）：不是模型库里的那一个，但还是这个动作
    const longer = info({ ...lib(second, 3), steps: 300 });
    expect(libraryEntryFor(longer)).toBeNull();
    expect(libraryActionOf(longer)).toBe('getup');
    expect(modelLabel(longer, false)).toEqual({ kind: 'modified', entry: second });
    // 平滑系数按 float32 比：板子回的是 float32
    expect(libraryEntryFor(info({ ...lib(second, 3), leg_alpha: Math.fround(0.45) }))).toBe(second);
  });

  test('下拉框：没挑过时选着板上装着的，装着旧版本时说有新版本；板上的不在模型库里就选着它自己；空着选最新的', () => {
    // 模型库里现在每个动作只有一个：自己造一个更早的版本
    const newest = latest('getup');
    const older: LibraryEntry = { ...newest, id: 'getup-older', name: 'getup getup_older', payloadCrc: 0x1, sha: 0x2 };
    const entries = [newest, older];
    expect(libraryPick(entries, { kind: 'library', entry: older }, null)).toEqual({ chosen: older, installed: true, newer: true });
    expect(libraryPick(entries, { kind: 'library', entry: newest }, null)).toEqual({ chosen: newest, installed: true, newer: false });
    // 挑了最新的：要装，不再说有新版本
    expect(libraryPick(entries, { kind: 'library', entry: older }, newest.id)).toEqual({ chosen: newest, installed: false, newer: false });
    // 自己训练的、从文件装的：下拉框显示它的名字，不用装；挑了模型库里的才能装
    expect(libraryPick(entries, { kind: 'named', name: 'my getup' }, null)).toEqual({ chosen: null, installed: true, newer: false });
    expect(libraryPick(entries, { kind: 'unnamed' }, older.id)).toEqual({ chosen: older, installed: false, newer: false });
    // 空着、坏了、还没读到：选着最新的
    expect(libraryPick(entries, { kind: 'slot', slotState: SlotState.EMPTY }, null)).toEqual({ chosen: newest, installed: false, newer: false });
    expect(libraryPick(entries, { kind: 'slot', slotState: SlotState.BAD_HEADER }, null)?.chosen).toBe(newest);
    expect(libraryPick(entries, { kind: 'loading' }, null)?.chosen).toBe(newest);
    // 模型库里没有这个动作的模型
    expect(libraryPick([], { kind: 'unknown' }, null)).toBeNull();
  });
});

describe('"安装 / 更新"装到哪（logic.ts 的 libraryUpdates，也是菜单上标的数）', () => {
  const plan = (infos: Partial<Record<number, ModelInfo>>) => libraryUpdates(infos).map(({ entry, slot }) => [entry.id, slot]);
  /** 以前导出的同一个网络：参数一样、自检数据不一样（payload_crc），当它是旧版本 */
  const stale = (entry: LibraryEntry, slot: number) => info({ ...lib(entry, slot), payload_crc: 0x0badf00d });

  test('空的板子：走路进位置 0，六个动作按默认装法进 1–6（和固件默认的开关通道对得上），不在默认装法里的 Giggle、Sassy、Proud、Hmph、跳舞进 7、8、9、10、11', () => {
    expect(plan(board())).toEqual([
      ['walk-ox1120-8000', 0], ['pick-ox1120-7500', 1], ['roll-ox1119-8000', 2], ['getup-ox1123-5750', 3], ['sit-ox1119-4999', 4], ['excited-ox1120-2250', 5],
      ['shy-ox1120-2750', 6], ['giggle-ox1126-2999', 7], ['sassy-ox1125-2750', 8], ['proud-ox1129-2999', 9], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11],
    ]);
  });

  test('同一个动作的旧版本就地换掉；装着最新的不算；别的装进下一个空位置', () => {
    // 走路、啄地是最新的，位置 3 是以前导出的起身（网络一样、自检数据不一样，也是旧版本）
    const demo = board({ 0: lib(latest('walk'), 0), 1: lib(latest('pick'), 1), 3: stale(latest('getup'), 3) });
    expect(plan(demo)).toEqual([['roll-ox1119-8000', 2], ['getup-ox1123-5750', 3], ['sit-ox1119-4999', 4], ['excited-ox1120-2250', 5], ['shy-ox1120-2750', 6], ['giggle-ox1126-2999', 7], ['sassy-ox1125-2750', 8], ['proud-ox1129-2999', 9], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11]]);
    // 旧的起身放在位置 9：还是换位置 9 那个，不另占一个
    const moved = board({ 0: lib(latest('walk'), 0), 9: stale(latest('getup'), 9) });
    expect(plan(moved)).toEqual([['pick-ox1120-7500', 1], ['roll-ox1119-8000', 2], ['getup-ox1123-5750', 9], ['sit-ox1119-4999', 3], ['excited-ox1120-2250', 4], ['shy-ox1120-2750', 5], ['giggle-ox1126-2999', 6], ['sassy-ox1125-2750', 7], ['proud-ox1129-2999', 8], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11]]);
    // 都是最新的：没有要装的
    const full = board(Object.fromEntries(LIBRARY_ACTIONS.map((action, slot) => [slot, lib(latest(action), slot)])));
    expect(plan(full)).toEqual([]);
  });

  test('不在模型库里的（自己训练的、从文件装的）不动，也不占它的位置', () => {
    const mine = board({
      0: info({ slot: 0, command: Command.STICKS, payload_crc: 1, name: 'walk my_walk' }),
      1: info({ slot: 1, command: Command.PHASE, payload_crc: 2, name: 'pick my_pick' }),
    });
    expect(plan(mine)).toEqual([['pick-ox1120-7500', 2], ['roll-ox1119-8000', 3], ['getup-ox1123-5750', 4], ['sit-ox1119-4999', 5], ['excited-ox1120-2250', 6], ['shy-ox1120-2750', 7], ['giggle-ox1126-2999', 8], ['sassy-ox1125-2750', 9], ['proud-ox1129-2999', 10], ['hmph-ox1128-2999', 11], ['tremendous70-ox1128-6999', 12]]);
  });

  test('以前导出的同一个网络（参数没改、自检数据不一样）：当它是旧版本，就地换成模型库的文件', () => {
    const old = (entry: LibraryEntry, slot: number) => info({ ...lib(entry, slot), payload_crc: 0x0badf00d });
    const board6 = board({ 0: old(latest('walk'), 0), 6: old(latest('pick'), 6) });
    expect(plan(board6)).toEqual([
      ['walk-ox1120-8000', 0], ['pick-ox1120-7500', 6], ['roll-ox1119-8000', 1], ['getup-ox1123-5750', 2], ['sit-ox1119-4999', 3], ['excited-ox1120-2250', 4],
      ['shy-ox1120-2750', 5], ['giggle-ox1126-2999', 7], ['sassy-ox1125-2750', 8], ['proud-ox1129-2999', 9], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11],
    ]);
    const label = modelLabel(old(latest('pick'), 6), false);
    expect(label).toEqual({ kind: 'stale', entry: latest('pick') });
    expect(libraryPick(entriesOf('pick'), label, null)).toEqual({ chosen: latest('pick'), installed: false, newer: false });
    expect(slotName(old(latest('pick'), 6), 6)).toEqual({ kind: 'action', action: 'pick' });
  });

  test('模型库的网络改过参数的算用户自己的：不换掉它，也不再装一个同样的动作', () => {
    const tuned = board({ 0: lib(latest('walk'), 0), 1: info({ ...lib(latest('pick'), 1), steps: 150 }) });
    expect(plan(tuned)).toEqual([['roll-ox1119-8000', 2], ['getup-ox1123-5750', 3], ['sit-ox1119-4999', 4], ['excited-ox1120-2250', 5], ['shy-ox1120-2750', 6], ['giggle-ox1126-2999', 7], ['sassy-ox1125-2750', 8], ['proud-ox1129-2999', 9], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11]]);
    // 走路模型也一样
    expect(plan(board({ 0: info({ ...lib(latest('walk'), 0), tilt_deg: 30 }) }))[0]).toEqual(['pick-ox1120-7500', 1]);
  });

  test('还没读到的位置不装；空位置不够时装到放不下为止', () => {
    expect(plan({})).toEqual([]);
    expect(plan({ 0: empty(0) })).toEqual([['walk-ox1120-8000', 0]]);
    expect(plan({ 0: lib(latest('walk'), 0), 12: empty(12), 14: empty(14) })).toEqual([['pick-ox1120-7500', 12], ['roll-ox1119-8000', 14]]);
    // 动作的位置都满了：只就地换旧版本的
    const crowded = board({
      ...Object.fromEntries(SLOTS.map((slot) => [slot, info({ slot, command: Command.ZERO, payload_crc: 100 + slot, name: `x${slot}` })])),
      0: lib(latest('walk'), 0),
      8: stale(latest('getup'), 8),
    });
    expect(plan(crowded)).toEqual([['getup-ox1123-5750', 8]]);
  });

  test('换了文件格式以后的旧文件（文件头坏了）：列出来能删，当空位置装新的', () => {
    // 刷了新固件，位置 1–10 是以前装的（固件不认），11–14 空着
    const broken = (slot: number) => info({ slot, slot_state: SlotState.BAD_HEADER });
    const old = board(Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((slot) => [slot, broken(slot)])));
    expect(listedActionSlots(old)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(firstFreeSlot(old)).toBe(1);
    // "安装 / 更新"照默认装法进 0–6、Giggle、Sassy、Proud、Hmph、跳舞接着进 7–11，不是挤到 11–14 去
    expect(plan(old)).toEqual([
      ['walk-ox1120-8000', 0], ['pick-ox1120-7500', 1], ['roll-ox1119-8000', 2], ['getup-ox1123-5750', 3], ['sit-ox1119-4999', 4], ['excited-ox1120-2250', 5],
      ['shy-ox1120-2750', 6], ['giggle-ox1126-2999', 7], ['sassy-ox1125-2750', 8], ['proud-ox1129-2999', 9], ['hmph-ox1128-2999', 10], ['tremendous70-ox1128-6999', 11],
    ]);
    // 读不了的列出来（能删），但不当空位置；正忙的过一会儿再读，不列
    const odd = board({ 1: info({ slot: 1, slot_state: SlotState.UNREADABLE }), 2: info({ slot: 2, slot_state: SlotState.BUSY }) });
    expect(listedActionSlots(odd)).toEqual([1]);
    expect(firstFreeSlot(odd)).toBe(3);
  });

  test('装着的动作位置、第一个空位置、"添加动作"能挑的', () => {
    const demo = board({ 0: lib(latest('walk'), 0), 1: lib(latest('pick'), 1), 3: stale(latest('getup'), 3) });
    expect(listedActionSlots(demo)).toEqual([1, 3]);
    expect(firstFreeSlot(demo)).toBe(2);
    expect(firstFreeSlot(demo, [2, 4])).toBe(5);
    expect(firstFreeSlot({ 0: empty(0) })).toBeNull(); // 位置 0 只放走路模型
    expect(firstFreeSlot({})).toBeNull();
    // 板上已经有的动作（不管哪个版本）不再列
    expect(addable(demo).map((e) => e.id)).toEqual(['roll-ox1119-8000', 'sit-ox1119-4999', 'excited-ox1120-2250', 'shy-ox1120-2750', 'giggle-ox1126-2999', 'sassy-ox1125-2750', 'proud-ox1129-2999', 'hmph-ox1128-2999', 'tremendous70-ox1128-6999']);
    expect(addable(board()).map((e) => e.id)).toEqual(LIBRARY.filter((e) => e.action !== 'walk').map((e) => e.id));
  });
});

describe('从模型库装、清空位置（store.ts）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useModels.setState({ job: null, outcome: null, downloading: null, downloadingSlot: null, libraryProblem: null, queue: [], clearing: null });
  });

  /** 假的连接：记下发了几次命令；装的时候连接已经断了 */
  function link() {
    const sent = { n: 0 };
    const session = {
      request: () => {
        sent.n += 1;
        return Promise.reject(new ClosedError());
      },
    } as unknown as DuckConnection;
    return { link: { session, sessionId: 7 }, sent };
  }
  const serve = (body: Uint8Array | null, status = 200) =>
    vi.fn(async () => ({ ok: status === 200, status, arrayBuffer: async () => (body ?? new Uint8Array()).slice().buffer }));
  /** 一个文件对得上的模型库条目 */
  const pickEntry = (): [LibraryEntry, Uint8Array] => {
    const file = makeModelFile(PRESETS.pick, 1000, 'pick test');
    return [{ id: 'pick-ox1120-7500', action: 'pick', name: 'pick test', bytes: file.length, payloadCrc: parseModelFile(file).payloadCrc, sha: 0xf34e990d }, file];
  };

  test('下载失败：不装，问题记在这一个模型上', async () => {
    vi.stubGlobal('fetch', serve(null, 404));
    const { link: l, sent } = link();
    await installFromLibrary(l, LIBRARY[1]!, 1, '啄地');
    expect(useModels.getState()).toMatchObject({ downloading: null, downloadingSlot: null, job: null, outcome: null });
    expect(useModels.getState().libraryProblem).toMatchObject({ id: LIBRARY[1]!.id, sessionId: 7, problem: 'download', detail: 'Error: HTTP 404' });
    expect(sent.n).toBe(0);
  });

  test('下载到的文件和模型库记的不一样：不装', async () => {
    vi.stubGlobal('fetch', serve(makeModelFile(PRESETS.pick)));
    const { link: l, sent } = link();
    await installFromLibrary(l, LIBRARY[1]!, 1, '啄地');
    expect(useModels.getState().libraryProblem).toMatchObject({ problem: 'libraryMismatch' });
    expect(sent.n).toBe(0);
  });

  test('文件对：交给安装，结果记在 outcome（这里连接断了），带着装到哪个位置；同时只下载一个', async () => {
    const [entry, file] = pickEntry();
    const fetch = serve(file);
    vi.stubGlobal('fetch', fetch);
    const { link: l, sent } = link();
    const first = installFromLibrary(l, entry, 6, '啄地');
    expect(useModels.getState()).toMatchObject({ downloading: entry.id, downloadingSlot: 6 });
    await installFromLibrary(l, entry, 6, '啄地');
    await first;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent.n).toBeGreaterThan(0);
    expect(useModels.getState()).toMatchObject({ libraryProblem: null, downloading: null, downloadingSlot: null, job: null });
    expect(useModels.getState().outcome).toMatchObject({ ok: false, code: 'closed', title: '啄地', slot: 6, sessionId: 7 });
  });

  test('全部装成最新：一个接一个，第一个就失败（这里下载不到、连接断了）就停，不往下装；还没轮到的位置记着，停了清掉', async () => {
    const fetch404 = serve(null, 404);
    vi.stubGlobal('fetch', fetch404);
    const { link: l, sent } = link();
    const items = LIBRARY.slice(0, 3).map((entry, slot) => ({ entry, slot, title: entry.id }));
    const queues: number[][] = [];
    const unsubscribe = useModels.subscribe((s) => queues.push(s.queue));
    await installLibrary(l, items);
    unsubscribe();
    // 装第一个（走路，位置 0）时，位置 1、2 等着
    expect(queues).toContainEqual([1, 2]);
    expect(useModels.getState().queue).toEqual([]);
    expect(fetch404).toHaveBeenCalledTimes(1);
    expect(sent.n).toBe(0);
    expect(useModels.getState().libraryProblem).toMatchObject({ id: LIBRARY[0]!.id, problem: 'download' });

    const [entry, file] = pickEntry();
    const fetchOk = serve(file);
    vi.stubGlobal('fetch', fetchOk);
    await installLibrary(l, [{ entry, slot: 1, title: '啄地' }, ...items]);
    expect(fetchOk).toHaveBeenCalledTimes(1);
    expect(useModels.getState().outcome).toMatchObject({ ok: false, code: 'closed', title: '啄地', slot: 1 });
  });

  test('清空一个位置：连接断了，结果记在 outcome（写在那一行下面）；清完不再标着在清', async () => {
    const { link: l, sent } = link();
    const clearing = clearSlot(l, 4, '坐站');
    expect(useModels.getState().clearing).toBe(4);
    await clearing;
    expect(sent.n).toBe(1);
    expect(useModels.getState()).toMatchObject({ clearing: null, outcome: { ok: false, code: 'closed', title: '坐站', slot: 4, sessionId: 7 } });
  });
});
