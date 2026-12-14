import { expect, test } from 'vitest';
import { retryWhileBusy } from '../../src/link/retry';
import { Reply, Why } from '../../src/protocol/commands';
import { clearsSoon, ReplyError } from '../../src/protocol/errors';

const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};

const flashBusy = () => new ReplyError(Reply.NOT_NOW, Why.FLASH_BUSY);

test('片外 Flash 在忙（NOT_NOW / FLASH_BUSY）时等一会儿再试，好了就返回', async () => {
  let calls = 0;
  const got = await retryWhileBusy(async () => {
    calls += 1;
    if (calls < 4) throw flashBusy();
    return 'ok';
  }, clock());
  expect([got, calls]).toEqual(['ok', 4]);
});

test('一直忙到时间就抛出去；别的失败马上抛，不重试', async () => {
  await expect(retryWhileBusy(async () => { throw flashBusy(); }, { ...clock(), withinMs: 500 })).rejects.toMatchObject({ status: Reply.NOT_NOW, why: Why.FLASH_BUSY });
  // 别的"现在不行"（上着力、有程序占着舵机、标定在采样……）等也没用：马上把原因交给页面
  for (const why of [Why.WALKING, Why.LEASED, Why.SAMPLING, Why.DRIVEN_ELSEWHERE, Why.NOT_ARMED, Why.VALUE, Why.FLASH]) {
    let calls = 0;
    const error = new ReplyError(Reply.NOT_NOW, why);
    expect(clearsSoon(error)).toBe(false);
    await expect(retryWhileBusy(async () => { calls += 1; throw error; }, clock())).rejects.toBe(error);
    expect(calls).toBe(1);
  }
});
