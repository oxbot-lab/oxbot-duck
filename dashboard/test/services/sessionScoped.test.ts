// 属于一次连接的状态（src/services/sessionScoped.ts）：舵机设置、声音、引导标定、对频、控制都用它。

import { expect, test } from 'vitest';
import { sessionScoped } from '../../src/services/sessionScoped';

const initial = { sessionId: null as number | null, count: 0, note: null as string | null };

test('页面看的：不是这次连接的就当是初始的', () => {
  const s = sessionScoped(initial);
  s.start(1, { count: 3 });
  expect(s.view(s.use.getState(), 1)).toMatchObject({ sessionId: 1, count: 3 });
  expect(s.view(s.use.getState(), 2)).toBe(initial);
  expect(s.current(2)).toEqual({ ...initial, sessionId: 2 });
});

test('动作开始：同一次连接接着写；换了连接先回到初始的', () => {
  const s = sessionScoped(initial);
  s.start(1, { count: 3 });
  s.start(1, { note: 'a' });
  expect(s.use.getState()).toEqual({ sessionId: 1, count: 3, note: 'a' });
  s.start(2, { note: 'b' });
  expect(s.use.getState()).toEqual({ sessionId: 2, count: 0, note: 'b' });
});

test('之后的结果：只写进同一次连接；旧连接上迟到的丢掉，不会把新连接的冲掉', () => {
  const s = sessionScoped(initial);
  s.start(1, { count: 1 });
  s.patch(1, (cur) => ({ count: cur.count + 1 }));
  expect(s.use.getState().count).toBe(2);
  s.start(2, { count: 10 });
  s.patch(1, { count: 99, note: '迟到的' });
  expect(s.use.getState()).toEqual({ sessionId: 2, count: 10, note: null });
});
