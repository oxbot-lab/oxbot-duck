// 演示模式里能看到的几件事，从仓库这一层整个走一遍（用 realistic 的模拟板子和模拟引导程序，所以要几秒）：
// 换模型、清空位置；更新固件（板子重启进 DFU、断开、用户选 DFU 设备、写完、新固件连上）。

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { createDemoChip, createDemoHandlers } from '../../src/app/pages';
import { makeFirmwareImage } from '../../src/modules/firmware/sim';
import { readImage, sessionFirmware } from '../../src/modules/firmware/store';

const stage = () => sessionFirmware.use.getState().stage;
const startFlash = sessionFirmware.start;
const pickDfu = sessionFirmware.pickDfu;
const firmwareHold = sessionFirmware.hold.get;
/** 正在刷、在等用户点"选择 DFU 设备" */
const waitingForPick = () => { const s = stage(); return s.kind === 'flashing' && s.needsPick; };
import type { LibraryEntry } from '../../src/modules/models/library';
import { ACTION_PARAMS } from '../../src/modules/models/library';
import { Command, parseModelFile, SlotState } from '../../src/modules/models/protocol';
import { cuesRequest, CueSource, decodeCues, NO_CUES } from '../../src/protocol/motionCues';
import { decodeSwitches, switchesRequest } from '../../src/protocol/switches';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { readModelInfos } from '../../src/modules/models/queries';
import { makeModelFile, PRESETS } from '../../src/modules/models/sim';
import { clearSlot, installFromLibrary, installModelFile, useModels } from '../../src/modules/models/store';
import { defaultServices } from '../../src/services';
import { claimBoard } from '../../src/services/board';
import { useDuck } from '../../src/store/duck';
import { configureModules, connectDemo, currentSession, demoUsb, disconnect } from '../../src/store/connect';

const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) {
      throw new Error('timed out');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
};

// 和 main.tsx 一样：演示用的模拟板子装上各模块的命令处理，演示的蓝牙板子上有板上蓝牙芯片
beforeAll(() => configureModules({ demoHandlers: createDemoHandlers(), demoChip: createDemoChip() }));
afterAll(() => disconnect());

const link = () => ({ session: currentSession()!, sessionId: useDuck.getState().sessionId });

describe('演示模式', () => {
  test('换模型：前滚翻装进空着的位置 2，STATUS 里位置 2 就绪', async () => {
    await connectDemo('usb');
    expect(useDuck.getState().phase).toBe('online');
    // 连上以后读到的 INFO：演示板子的命令表里有各模块的命令（标定、声音、控制、GPS 插座的设置……）
    const info = useDuck.getState().info;
    expect(info).toMatchObject({ firmware: '0.1.0-dev', board: 'flow-aio45', commands: { [Op.INFO]: 1, [Op.MODELS]: 1, [Op.SWITCHES]: 1, [Op.CALIBRATE]: 1, [Op.SOUND]: 1, [Op.DRIVE]: 1, [Op.AUX_PORT]: 1 } });
    // 演示板子一开始：走路 0、啄地 1、起身 3，别的空着（默认配置里的三个）
    const before = (await readModelInfos(currentSession()!)).infos;
    expect([0, 1, 2, 3, 4].map((slot) => before[slot]?.slot_state)).toEqual([1, 1, 0, 1, 0]);
    await installModelFile(link(), makeModelFile(PRESETS.roll, 4000, 'roll demo'), 2, 'roll demo');
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 2, status: 1 });
    expect((await readModelInfos(currentSession()!)).infos[2]).toMatchObject({ name: 'roll demo', command: Command.ZERO, steps: 250 });
    await until(() => useDuck.getState().status?.model_status[2] === 1);
  }, 10000);

  test('换模型：坐站装进位置 4、表情动作装进位置 5', async () => {
    await connectDemo('usb');
    await installModelFile(link(), makeModelFile(PRESETS.sit, 3000, 'sit demo'), 4, 'sit demo');
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 4, status: 1 });
    await installModelFile(link(), makeModelFile(PRESETS.expressive, 3000, 'expressive demo'), 5, 'expressive demo');
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 5, status: 1 });
    const infos = (await readModelInfos(currentSession()!)).infos;
    // 每个位置的回复带它自己的模型：刚装的两个都有自检误差
    expect([infos[4]?.name, infos[5]?.name, infos[4]!.selftest_error > 0, infos[5]!.selftest_error > 0]).toEqual(['sit demo', 'expressive demo', true, true]);
    // STATUS 里每个位置的模型状态各半个字节：刚装的坐站、表情动作就绪，走路模型一开始就在
    await until(() => useDuck.getState().status?.model_status[5] === 1);
    expect(useDuck.getState().status).toMatchObject({ version: 1, ready: true });
    expect(useDuck.getState().status?.model_status.slice(0, 7)).toEqual([1, 1, 1, 1, 1, 1, 0]);
  }, 10000);

  test('换走路模型：装进位置 0；装完就绪', async () => {
    await connectDemo('usb');
    // 演示板子上一开始就有模型库里的走路模型
    expect((await readModelInfos(currentSession()!)).infos[0]).toMatchObject({ slot_state: 1, command: Command.STICKS, name: 'walk walk_ox1120_8000', resident_slot: 0 });
    await installModelFile(link(), makeModelFile(PRESETS.walk, 3000, 'my walk'), 0, 'my walk');
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 0, status: 1 });
    expect((await readModelInfos(currentSession()!)).infos[0]?.name).toBe('my walk');
    await until(() => useDuck.getState().status?.model_status[0] === 1);
    expect(useDuck.getState().status?.ready).toBe(true);
  }, 10000);

  test('放错位置：动作装进位置 0、走路模型装进位置 1，板子拒绝（MODEL_KIND），原来的还在', async () => {
    await connectDemo('usb');
    await installModelFile(link(), makeModelFile(PRESETS.pick, 3000, 'pick in 0'), 0, 'pick in 0');
    expect(useModels.getState().outcome).toMatchObject({ ok: false, slot: 0, code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_KIND } });
    await installModelFile(link(), makeModelFile(PRESETS.walk, 3000, 'walk in 1'), 1, 'walk in 1');
    expect(useModels.getState().outcome).toMatchObject({ ok: false, slot: 1, code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_KIND } });
    const infos = (await readModelInfos(currentSession()!)).infos;
    expect([infos[0]?.name, infos[1]?.name]).toEqual(['my walk', 'pick pick_ox1120_7500']);
  }, 10000);

  test('清空一个位置（MODELS 的 CLEAR）：位置空了，STATUS 里马上也是空的', async () => {
    await connectDemo('usb');
    await clearSlot(link(), 5, 'expressive demo');
    expect(useModels.getState()).toMatchObject({ clearing: null, outcome: null });
    expect(useDuck.getState().status?.model_status[5]).toBe(0);
    expect((await readModelInfos(currentSession()!)).infos[5]?.slot_state).toBe(SlotState.EMPTY);
  }, 10000);

  test('更新固件：重启进 DFU、选设备、写完、新固件连上', async () => {
    await connectDemo('usb');
    const image = await readImage(makeFirmwareImage({ bytes: 24000 }), null);
    expect(image.walkAll).toBe(true);
    // walk-all 固件会改 EOPB0：没勾同意不开始
    await startFlash(defaultServices, image, false);
    expect(stage().kind).toBe('idle');
    const flashing = startFlash(defaultServices, image, true);
    // 板子断开 USB 以后：不回连接页、不提示"连接断开了"
    await until(waitingForPick);
    expect(useDuck.getState().phase).toBe('idle');
    expect(useDuck.getState().error).toBeNull();
    // 正在刷：占住屏幕，不能离开
    expect(firmwareHold()).toEqual({ busy: true });
    await pickDfu();
    await flashing;
    expect(stage()).toMatchObject({
      kind: 'done',
      outcome: { ok: true, verified: true },
      steps: ['restart', 'findDfu', 'pickDfu', 'erase', 'write', 'verify', 'start'],
      hold: false,
    });
    // 新固件连上了：不再占着
    expect(firmwareHold()).toBeNull();
    expect(useDuck.getState().phase).toBe('online');
    // 片外 Flash 不受固件更新影响：上一个测试装的前滚翻还在
    expect(useDuck.getState().status?.model_status[2]).toBe(1);
  }, 15000);

  test('第二次更新：已经授权过，不用再选设备', async () => {
    await startFlash(defaultServices, await readImage(makeFirmwareImage({ bytes: 6000 }), null), true);
    const fw = stage();
    expect(fw).toMatchObject({ kind: 'done', outcome: { ok: true }, hold: false });
    expect(fw.kind === 'done' && fw.steps).not.toContain('pickDfu');
  }, 15000);

  test('重启进不了 DFU、回到原来的固件：列表是空的也接着等，板子回来以后报 notInDfu', async () => {
    await connectDemo('usb');
    demoUsb.failNextEntry();
    const flashing = startFlash(defaultServices, await readImage(makeFirmwareImage({ bytes: 6000 }), null), true);
    await until(waitingForPick);
    await pickDfu(); // 列表里没有 DFU 设备
    expect(stage()).toMatchObject({ kind: 'flashing', pickEmpty: true, needsPick: true });
    await flashing;
    expect(stage()).toMatchObject({ kind: 'done', outcome: { ok: false, code: 'notInDfu' } });
    expect(useDuck.getState().phase).toBe('online');
  }, 15000);

  test('别的页正在用板子（设置舵机）：装模型、更新固件都不开始；放开以后照常', async () => {
    await connectDemo('usb');
    const release = claimBoard('servoSetup')!;
    const outcome = useModels.getState().outcome;
    await installModelFile(link(), makeModelFile(PRESETS.roll, 4000, 'roll again'), 2, 'roll again');
    expect(useModels.getState()).toMatchObject({ job: null, outcome });
    const before = stage();
    await startFlash(defaultServices, await readImage(makeFirmwareImage({ bytes: 6000, walkAll: false }), null), false);
    expect(stage()).toBe(before);
    release();
    await installModelFile(link(), makeModelFile(PRESETS.roll, 4000, 'roll again'), 2, 'roll again');
    expect(useModels.getState().outcome).toMatchObject({ ok: true, title: 'roll again' });
  }, 15000);

  test('从模型库装一个动作：这个位置的配音设成它推荐的，别的位置不动', async () => {
    await connectDemo('usb');
    const file = makeModelFile(ACTION_PARAMS.giggle, 2000, 'giggle demo');
    const entry: LibraryEntry = { id: 'giggle-demo', action: 'giggle', name: 'giggle demo', bytes: file.length, payloadCrc: parseModelFile(file).payloadCrc, sha: 0xf34e990d };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => file.slice().buffer })));
    try {
      await installFromLibrary(link(), entry, 8, 'Giggle');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 8 });
    const table = decodeCues(await currentSession()!.request(Op.SOUND, cuesRequest.read()));
    expect(table.source).toBe(CueSource.SAVED);
    expect(table.cues[8]).toEqual({ ...NO_CUES, start: [95] }); // 大笑
    expect(table.cues[1]).toEqual({ ...NO_CUES, start: [38, 43, 29], mouth: [26, 48, 25], done: [24, 39, 30] }); // 预设混搭
  }, 10000);

  test('从模型库装：没设过的配上推荐的开关和配音；设过的（这里是位置 8 改过的配音）不覆盖', async () => {
    await connectDemo('usb');
    const session = currentSession()!;
    const serve = (file: Uint8Array) => vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => file.slice().buffer }));
    const roll = makeModelFile(ACTION_PARAMS.roll, 2000, 'roll demo');
    const rollEntry: LibraryEntry = { id: 'roll-demo', action: 'roll', name: 'roll demo', bytes: roll.length, payloadCrc: parseModelFile(roll).payloadCrc, sha: 0xf34e990d };
    vi.stubGlobal('fetch', serve(roll));
    try {
      await installFromLibrary(link(), rollEntry, 9, '前滚翻');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(useModels.getState().outcome).toMatchObject({ ok: true, slot: 9 });
    expect(decodeSwitches(await session.request(Op.SWITCHES, switchesRequest.read())).channels[9]).toBe(10);
    expect(decodeCues(await session.request(Op.SOUND, cuesRequest.read())).cues[9]).toEqual({ ...NO_CUES, start: [13, 11, 20] });
    // 位置 8 的 Giggle 改成兴奋，再装一次：还是兴奋
    const table = decodeCues(await session.request(Op.SOUND, cuesRequest.read()));
    await session.request(Op.SOUND, cuesRequest.save(table.cues.map((c, i) => (i === 8 ? { ...NO_CUES, start: [15] } : c)))); // 兴奋
    const giggle = makeModelFile(ACTION_PARAMS.giggle, 2000, 'giggle demo');
    const giggleEntry: LibraryEntry = { id: 'giggle-demo', action: 'giggle', name: 'giggle demo', bytes: giggle.length, payloadCrc: parseModelFile(giggle).payloadCrc, sha: 0xf34e990d };
    vi.stubGlobal('fetch', serve(giggle));
    try {
      await installFromLibrary(link(), giggleEntry, 8, 'Giggle');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(decodeCues(await session.request(Op.SOUND, cuesRequest.read())).cues[8]).toEqual({ ...NO_CUES, start: [15] });
  }, 10000);

  test('经蓝牙更新固件：蓝牙没断，网页认出板子重启过，重读 INFO（是新固件的版本），换一个连接编号', async () => {
    await connectDemo('ble');
    const before = useDuck.getState();
    expect(before.info).toMatchObject({ firmware: '0.1.0-dev', commit: 'bb0d6f16' });
    const bytes = makeFirmwareImage({ bytes: 6000 });
    // duck-onboard 编进固件的 build-info：新固件的 INFO 报这里的版本和提交
    bytes.set(new TextEncoder().encode('Oxbot Duck build-info 1\nversion=0.2.0\ncommit=0123456789abcdef0123456789abcdef01234567\ndirty=no\n\0'), 0x200);
    await startFlash(defaultServices, await readImage(bytes, null), true);
    expect(stage()).toMatchObject({ kind: 'done', via: 'ble', outcome: { ok: true } });
    await until(() => useDuck.getState().info?.firmware === '0.2.0');
    const after = useDuck.getState();
    expect(after).toMatchObject({ phase: 'online', port: 'ble', info: { commit: '01234567' } });
    expect(after.sessionId).toBeGreaterThan(before.sessionId);
    expect(after.debug).toMatchObject({ cpu_mhz: 144 });
  }, 20000);

  test('走路时板子拒绝重启：报 refused 和板子说的原因（上着力），还连着', async () => {
    await connectDemo('usb', true);
    await startFlash(defaultServices, await readImage(makeFirmwareImage({ bytes: 6000, walkAll: false }), null), false);
    // 还连着板子：结果留着，但不占住屏幕
    expect(stage()).toMatchObject({ kind: 'done', outcome: { ok: false, code: 'refused', why: { status: Reply.NOT_NOW, why: Why.WALKING } }, hold: false });
    expect(useDuck.getState().phase).toBe('online');
    expect(firmwareHold()).toBeNull();
  }, 10000);
});
