// 装模型、清空位置：对着模拟板子（modules/models/sim.ts 照 src/storage/model_store.c 的规矩：擦除 1 秒、按顺序写页、COMMIT 核对 CRC-32、CLEAR 清空一个位置）。

import { afterEach, describe, expect, test } from 'vitest';
import { installModel } from '../../src/modules/models/flow';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { Op, Reply, Why } from '../../src/protocol/commands';
import { ReplyError } from '../../src/protocol/errors';
import { Command, MODEL_PAGE, modelsRequest, SlotState } from '../../src/modules/models/protocol';
import { ProgressState } from '../../src/protocol/progress';
import { decodeStatus } from '../../src/protocol/status';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { askModels } from '../../src/modules/models/queries';
import { createModelsSim, makeModelFile, PRESETS } from '../../src/modules/models/sim';
import type { Port } from '../../src/transport/transport';
import { flush } from '../helpers';

const sessions: DuckSession[] = [];
const quiet: SessionListener = { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };

async function connect(port: Port = 'usb', walking = false) {
  let now = 0;
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers: createModelsSim() });
  const session = new DuckSession(duck, quiet);
  sessions.push(session);
  await session.start();
  await flush();
  const ask = askModels(session);
  // 等待用板子的时钟：sleep(100) 就是让板子过 100 ms
  const sleep = async (ms: number) => {
    now += ms;
  };
  return { duck, session, ask, sleep };
}

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

describe('装模型', () => {
  test('擦除、每页写一次、COMMIT，前滚翻装进空着的位置 2 以后就绪', async () => {
    const { duck, session, ask, sleep } = await connect();
    expect((await ask(modelsRequest.read(2), 500)).slot_state).toBe(SlotState.EMPTY);
    const file = makeModelFile(PRESETS.roll, 3 * MODEL_PAGE + 10, 'roll test');
    const phases: string[] = [];
    const erased: number[] = [];
    const info = await installModel(ask, 2, file, { sleep, onProgress: (p, done) => (phases.push(p), p === 'erase' && erased.push(done)) });
    // COMMIT 的回复：这个位置和它的模型（自检误差）；擦除做完了，上传结束了
    expect([info.slot, info.slot_state, info.upload_bytes]).toEqual([2, SlotState.HAS_MODEL, 0]);
    expect(info.selftest_error).toBeGreaterThan(0);
    expect(info.progress).toMatchObject({ state: ProgressState.DONE, which: 2, done: 65536, total: 65536 });
    // 擦除的进度：先是 0，擦完是整块
    expect([erased[0], erased.at(-1)]).toEqual([0, 65536]);
    expect(phases[0]).toBe('erase');
    expect(phases.filter((p) => p === 'write')).toHaveLength(4);
    expect(phases.at(-1)).toBe('commit');
    // 回复里带着文件头里的参数
    const after = await ask(modelsRequest.read(2), 500);
    expect([after.slot_state, after.name]).toEqual([SlotState.HAS_MODEL, 'roll test']);
    expect(after).toMatchObject({ command: PRESETS.roll.command, trigger: PRESETS.roll.trigger, flags: PRESETS.roll.flags, steps: 250, min_steps: 95 });
    // STATUS 里位置 2 也就绪了
    expect(decodeStatus(await session.client.request(Op.STATUS)).model_status[2]).toBe(1);
    expect(duck.forbiddenSeen).toBe(0);
  });

  test('机器鸭上着力：BEGIN 回 NOT_NOW / WALKING，报"没能开始"和板子说的原因', async () => {
    const { ask, sleep } = await connect('usb', true);
    await expect(installModel(ask, 2, makeModelFile(PRESETS.pick), { sleep })).rejects.toMatchObject({ code: 'begin', reason: { status: Reply.NOT_NOW, why: Why.WALKING } });
    // 看（子命令 0）上着力时照样行
    await expect(ask(modelsRequest.read(0), 500)).resolves.toMatchObject({ version: 1, slot: 0 });
  });

  test('位置 0 只收走路模型、1–14 只收动作：放错了 BEGIN 回 BAD_REQUEST / MODEL_KIND，位置里的不动', async () => {
    const { ask, sleep } = await connect();
    await expect(installModel(ask, 0, makeModelFile(PRESETS.roll), { sleep })).rejects.toMatchObject({ code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_KIND } });
    await expect(installModel(ask, 1, makeModelFile(PRESETS.walk), { sleep })).rejects.toMatchObject({ code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_KIND } });
    await expect(installModel(ask, 14, makeModelFile(PRESETS.walk), { sleep })).rejects.toMatchObject({ code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_KIND } });
    // 拒绝了：演示板子原来装着的走路、啄地还在
    expect((await ask(modelsRequest.read(0), 500)).command).toBe(Command.STICKS);
    expect((await ask(modelsRequest.read(1), 500)).name).toBe('pick pick_ox1120_7500');
    // 放对了就行：走路模型进位置 0，按住的动作进位置 14
    await expect(installModel(ask, 0, makeModelFile(PRESETS.walk), { sleep })).resolves.toMatchObject({ slot: 0, slot_state: SlotState.HAS_MODEL });
    await expect(installModel(ask, 14, makeModelFile(PRESETS.sit), { sleep })).resolves.toMatchObject({ slot: 14, command: Command.HOLD });
  });

  test('没有的位置：BEGIN 回 BAD_REQUEST / MODEL_TOO_BIG，READ 说读不了', async () => {
    const { ask, sleep } = await connect();
    await expect(installModel(ask, 15, makeModelFile(PRESETS.pick), { sleep })).rejects.toMatchObject({ code: 'begin', reason: { why: Why.MODEL_FILE } });
    await expect(ask(modelsRequest.read(15), 500)).resolves.toMatchObject({ slot: 15, slot_state: SlotState.UNREADABLE });
  });

  test('清空一个位置（CLEAR）：位置空了，STATUS 里也空了；上着力时不行', async () => {
    const { session, ask } = await connect();
    const status = async () => decodeStatus(await session.client.request(Op.STATUS));
    expect((await status()).model_status.slice(0, 4)).toEqual([1, 1, 0, 1]);
    await expect(ask(modelsRequest.clear(3), 500)).resolves.toMatchObject({ slot: 3, slot_state: SlotState.EMPTY });
    expect((await ask(modelsRequest.read(3), 500)).slot_state).toBe(SlotState.EMPTY);
    expect((await status()).model_status.slice(0, 4)).toEqual([1, 1, 0, 0]);
    // 空着的再清一次也行；长度不对、没有的位置不行
    await expect(ask(modelsRequest.clear(3), 500)).resolves.toMatchObject({ slot_state: SlotState.EMPTY });
    await expect(ask(Uint8Array.of(4), 500)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    await expect(ask(modelsRequest.clear(15), 500)).rejects.toMatchObject({ why: Why.MODEL_FILE });
    // 走路模型也能清：清了就站不起来
    await ask(modelsRequest.clear(0), 500);
    expect(await status()).toMatchObject({ ready: false });
    const walking = await connect('usb', true);
    await expect(walking.ask(modelsRequest.clear(1), 500)).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.WALKING });
  });

  test('正在擦的时候清空：NOT_NOW / FLASH_BUSY', async () => {
    const { ask } = await connect();
    await ask(modelsRequest.begin(2, makeModelFile(PRESETS.pick)), 500);
    await expect(ask(modelsRequest.clear(2), 500)).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.FLASH_BUSY });
  });

  test('给的不是模型文件：BEGIN 回 BAD_REQUEST / MODEL_HEADER', async () => {
    const { ask, sleep } = await connect();
    const junk = makeModelFile(PRESETS.pick);
    junk[0]! ^= 0xff; // 文件头的头四个字节不对
    await expect(installModel(ask, 2, junk, { sleep })).rejects.toMatchObject({ code: 'begin', reason: { status: Reply.BAD_REQUEST, why: Why.MODEL_FILE } });
  });

  test('蓝牙口也能装模型', async () => {
    const { ask, sleep } = await connect('ble');
    await expect(installModel(ask, 2, makeModelFile(PRESETS.pick), { sleep })).resolves.not.toThrow();
  });

  test('数据和文件头记的 CRC 不一致：COMMIT 回 FAILED / FLASH_VERIFY，位置是空的，上传结束了', async () => {
    const { ask, sleep } = await connect();
    const file = makeModelFile(PRESETS.pick, 600);
    file[200]! ^= 0xff; // 改数据、不改文件头：板子 COMMIT 时才发现
    await expect(installModel(ask, 2, file, { sleep })).rejects.toMatchObject({ code: 'commit', reason: { status: Reply.FAILED, why: Why.FLASH } });
    // 失败的回复不带位置信息：要看就再读一次。擦除是做完了的，没成的是 COMMIT（它自己回了失败）
    const after = await ask(modelsRequest.read(2), 500);
    expect([after.slot_state, after.upload_bytes, after.progress.state]).toEqual([SlotState.EMPTY, 0, ProgressState.DONE]);
  });

  test('擦除没完时 WRITE 回 NOT_NOW / FLASH_BUSY；没 BEGIN 就 WRITE、COMMIT 回 BAD_REQUEST / ORDER；不认识的子命令 NO_STEP', async () => {
    const { ask } = await connect();
    const file = makeModelFile(PRESETS.pick, 300);
    await expect(ask(modelsRequest.write(0, file.subarray(128, 384)), 500)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.ORDER });
    await expect(ask(modelsRequest.commit(), 500)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.ORDER });
    await ask(modelsRequest.begin(2, file), 500);
    const error = await ask(modelsRequest.write(0, file.subarray(128, 384)), 500).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReplyError);
    expect(error).toMatchObject({ status: Reply.NOT_NOW, why: Why.FLASH_BUSY });
    await expect(ask(Uint8Array.of(9), 500)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
    await expect(ask(new Uint8Array(), 500)).rejects.toMatchObject({ status: Reply.BAD_REQUEST, why: Why.MALFORMED });
  });

  test('擦除没成：原因是进度里的那个（原因表里的编号）', async () => {
    const { ask: real, sleep } = await connect();
    const stuck: typeof real = async (payload, timeoutMs) => {
      const info = await real(payload, timeoutMs);
      // BEGIN 以后板子自己在擦；这里假装它擦到超时：进度是失败和原因，上传结束了
      return { ...info, upload_bytes: 0, progress: { ...info.progress, state: ProgressState.FAILED, why: Why.FLASH } };
    };
    await expect(installModel(stuck, 2, makeModelFile(PRESETS.pick), { sleep })).rejects.toMatchObject({ code: 'erase', reason: { status: Reply.FAILED, why: Why.FLASH } });
  });

  test('写一页时板子回了别的失败（片外 Flash 出错）：报"写入失败"、第几个字节、原因；片外 Flash 在忙只是多等一下', async () => {
    const { ask: real, sleep } = await connect();
    const file = makeModelFile(PRESETS.pick, 2 * MODEL_PAGE);
    let writes = 0;
    const flaky: typeof real = async (payload, timeoutMs) => {
      if (payload[0] === 2) {
        writes += 1;
        if (writes === 1) {
          throw new ReplyError(Reply.NOT_NOW, Why.FLASH_BUSY); // 第一页先忙一次：等一下再写同一页
        }
        if (writes === 3) {
          throw new ReplyError(Reply.FAILED, Why.FLASH); // 第二页写坏了
        }
      }
      return real(payload, timeoutMs);
    };
    await expect(installModel(flaky, 2, file, { sleep })).rejects.toMatchObject({ code: 'write', offset: MODEL_PAGE, reason: { status: Reply.FAILED, why: Why.FLASH } });
    expect(writes).toBe(3);
  });
});
