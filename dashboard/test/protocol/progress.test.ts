// 慢的事的进度：MODELS 和 CALIBRATE 回复开头的同一块，和等它做完的 waitDone。

import { describe, expect, test } from 'vitest';
import type { Progress } from '../../src/protocol/progress';
import { decodeProgress, ProgressState, waitDone } from '../../src/protocol/progress';

const at = (state: number, done = 0): { progress: Progress } => ({ progress: { state, why: 0, which: 1, done, total: 3 } });

describe('进度', () => {
  test('12 个字节：版本、状态、原因、是哪一件、做了多少、一共多少（u32，小端）', () => {
    const b = Uint8Array.of(9, 3, 106, 2, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x04, 0x00);
    expect(decodeProgress(b)).toEqual({ state: ProgressState.FAILED, why: 106, which: 2, done: 65536, total: 262144 });
    expect(() => decodeProgress(b.subarray(0, 11))).toThrow(/progress/);
  });

  test('还在进行就隔一会儿再问，直到不是"进行中"；每次问到的都交出来', async () => {
    const replies = [at(ProgressState.RUNNING, 2), at(ProgressState.DONE, 3)];
    const slept: number[] = [];
    const seen: number[] = [];
    const last = await waitDone(at(ProgressState.RUNNING, 1), async () => replies.shift()!, {
      progress: (r) => r.progress,
      everyMs: 100,
      sleep: async (ms) => void slept.push(ms),
      seen: (r) => seen.push(r.progress.done),
    });
    expect([last.progress.state, slept, seen]).toEqual([ProgressState.DONE, [100, 100], [2, 3]]);
  });

  test('开始那一步的回复已经不是"进行中"：不再问', async () => {
    const failed = at(ProgressState.FAILED);
    await expect(waitDone(failed, () => Promise.reject(new Error('不该问')), { progress: (r) => r.progress, everyMs: 100 })).resolves.toBe(failed);
  });

  test('说停就停（页面关了）：结果是 null', async () => {
    let asks = 0;
    const r = await waitDone(at(ProgressState.RUNNING), async () => (asks++, at(ProgressState.RUNNING)), {
      progress: (reply) => reply.progress,
      everyMs: 10,
      sleep: async () => {},
      stop: () => asks >= 2,
    });
    expect([r, asks]).toEqual([null, 2]);
  });
});
