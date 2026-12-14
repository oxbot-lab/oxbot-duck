// 连接的流程（store/connect.ts）：同一时间只能有一个会话往仓库里写。
// 2026-11-23 真板上看到过：网址带 ?demo 的页面，开发时 React 的 StrictMode 把"连演示"跑了两次，两次撞在一起，
// 先建的演示会话没人关；之后连上机器鸭实机，STATUS 每 0.3 秒在机器鸭实机和演示机器鸭之间来回换，概览、模型页一直闪。

import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createDemoHandlers } from '../../src/app/pages';
import { DuckState } from '../../src/protocol/status';
import { DuckSession } from '../../src/session/session';
import { configureModules, connectDemo, currentSession, disconnect } from '../../src/store/connect';
import { useDuck } from '../../src/store/duck';

beforeAll(() => configureModules({ demoHandlers: createDemoHandlers() }));
afterAll(() => disconnect());

test('两次连接撞在一起：先开始的那个会话被关掉，仓库里只有后连上的那只机器鸭', async () => {
  const started = vi.spyOn(DuckSession.prototype, 'start');
  const closed = vi.spyOn(DuckSession.prototype, 'close');
  // 第一只在走路，第二只松力：仓库里出现"走路"就说明第一个会话还在写
  await Promise.all([connectDemo('usb', true), connectDemo('usb', false)]);
  expect(useDuck.getState().phase).toBe('online');
  // 被顶掉的会话关掉了（不然真板上它一直占着串口）
  const others = started.mock.contexts.filter((s) => s !== currentSession());
  expect(others).toHaveLength(1);
  expect(closed.mock.contexts).toContain(others[0]);
  started.mockRestore();
  closed.mockRestore();

  const states = new Set<number>();
  const stop = useDuck.subscribe((s) => s.status && states.add(s.status.state));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  stop();
  expect(states.size).toBeGreaterThan(0);
  expect(states.has(DuckState.WALKING)).toBe(false);
});

test('连接启动失败：提示真正的原因，不被关连接时的回调清掉', async () => {
  // 传输已经打开、读状态没有回复：关传输时会话的 closed 回调先跑，以前它把仓库清空，"没有回复"就丢了
  const start = DuckSession.prototype.start;
  const spy = vi.spyOn(DuckSession.prototype, 'start').mockImplementationOnce(async function (this: DuckSession) {
    await start.call(this);
    throw Object.assign(new Error('no reply'), { name: 'TimeoutError' });
  });
  await connectDemo('usb');
  spy.mockRestore();
  expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'noReply' });
  expect(currentSession()).toBeNull();
});
