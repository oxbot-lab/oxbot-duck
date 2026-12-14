// @vitest-environment jsdom
// GPS 插座那一页，在 jsdom 里照 main.tsx 把整个 App 装起来，连演示的模拟板子，像用户那样选、保存：
// 页面上分得清"现在用的"和"保存的"，存了以后一直提示要重启。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

// 在路由建起来之前（import 之前）：用 ?demo 直接打开这一页，页面用中文
vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
  history.replaceState(null, '', '/?demo#/auxPort');
});

import { App } from '../../src/app/App';
import { createDemoChip, createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import { zh as common } from '../../src/i18n/zh';
import { FakeAuxPort, SIM_BAUDS } from '../../src/modules/auxPort/sim';
import { Why } from '../../src/protocol/commands';
import { refuse } from '../../src/sim/handler';
import { strings } from '../../src/modules/auxPort/strings';
import { configureModules, disconnect } from '../../src/store/connect';

const zh = strings.zh;
const fill = (text: string, vars: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name]));

// 演示板子的命令处理：测试要拿到模拟的 GPS 插座设置，改它"这次开机还能保存几次"
const demoHandlers = createDemoHandlers();

beforeAll(() => {
  // 和 main.tsx 一样
  registerModuleStrings();
  configureModules({ demoHandlers, demoChip: createDemoChip() });
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});

afterAll(async () => {
  cleanup();
  await disconnect();
});

test('新机器鸭是语音板；选开发板、换波特率、保存：提示重启以后生效，现在用的不变；改回语音板就不用重启', async () => {
  // 说明那一段出来，就是设置读到了（读到之前同一个标题下面是"正在读取…"）
  const hint = await screen.findByText(zh['port.hint'], {}, { timeout: 8000 });
  const card = hint.closest('section') as HTMLElement;
  const selects = () => within(card).getAllByRole('combobox') as HTMLSelectElement[];
  const save = () => within(card).getByRole('button', { name: zh['port.save'] }) as HTMLButtonElement;
  const nowAudio = fill(zh['port.now'], { now: zh['role.2'] });

  // 读到的：语音板，没有波特率那一行，没改过所以保存是灰的
  expect(selects()).toHaveLength(1);
  expect(selects()[0]!.value).toBe('2');
  expect([...selects()[0]!.options].map((o) => o.textContent)).toEqual([zh['role.2'], zh['role.3'], zh['role.1']]);
  expect(save().disabled).toBe(true);
  expect(within(card).getByText(nowAudio)).toBeTruthy();
  expect(within(card).getByText(zh['roleHint.2'])).toBeTruthy();

  // 选开发板：多出波特率，先填 1.5 Mbaud，六档都在
  fireEvent.change(selects()[0]!, { target: { value: '3' } });
  expect(selects()).toHaveLength(2);
  expect(selects()[1]!.value).toBe('1500000');
  expect([...selects()[1]!.options].map((o) => Number(o.value))).toEqual([...SIM_BAUDS]);
  expect(within(card).getByText(zh['roleHint.3'])).toBeTruthy();
  fireEvent.change(selects()[1]!, { target: { value: '115200' } });
  expect(save().disabled).toBe(false);

  // 保存：说要重启（只说一遍：等重启的那条已经说了已保存）；"现在用的"还是语音板，下拉框显示保存的，保存又灰了
  fireEvent.click(save());
  const computer = fill(zh['port.computerAt'], { role: zh['role.3'], baud: 115200 });
  const pending = fill(zh['port.pending'], { saved: computer, now: zh['role.2'] });
  await screen.findByText(pending);
  expect(screen.queryByText(zh['port.saved'])).toBeNull();
  expect(within(card).getByText(nowAudio)).toBeTruthy();
  expect(selects().map((s) => s.value)).toEqual(['3', '115200']);
  expect(save().disabled).toBe(true);

  // 改了没存：能撤销，撤销以后回到保存的
  fireEvent.change(selects()[0]!, { target: { value: '1' } });
  expect(selects()).toHaveLength(1);
  expect(screen.queryByText(zh['port.saved'])).toBeNull(); // 上一次的结果清掉了
  expect(screen.getByText(pending)).toBeTruthy(); // 等着重启的提示还在
  fireEvent.click(within(card).getByRole('button', { name: zh['port.undo'] }));
  expect(selects().map((s) => s.value)).toEqual(['3', '115200']);

  // 改回语音板：和现在用的一样，不用重启，提示没了
  fireEvent.change(selects()[0]!, { target: { value: '2' } });
  fireEvent.click(save());
  await screen.findByText(zh['port.savedSame']);
  await waitFor(() => expect(screen.queryByText(pending)).toBeNull());
  expect(selects().map((s) => s.value)).toEqual(['2']);
});

test('没存上：板子回的是失败，页面照它说的原因提示（上着力），设置没变、改动还在', async () => {
  const hint = await screen.findByText(zh['port.hint'], {}, { timeout: 8000 });
  const card = hint.closest('section') as HTMLElement;
  const select = () => within(card).getAllByRole('combobox')[0] as HTMLSelectElement;
  const save = () => within(card).getByRole('button', { name: zh['port.save'] }) as HTMLButtonElement;
  const sim = demoHandlers.find((h): h is FakeAuxPort => h instanceof FakeAuxPort)!;
  const handle = sim.handle.bind(sim);
  sim.handle = (payload, ctx) => (payload.length === 5 ? refuse(Why.WALKING) : handle(payload, ctx)); // 保存时上着力

  expect(select().value).toBe('2');
  fireEvent.change(select(), { target: { value: '1' } });
  fireEvent.click(save());
  // NOT_NOW / WALKING：原因表里的那句话填进"没有保存：…"
  const said = fill(zh['port.failed'], { reason: common['why.64'] });
  expect(said).toBe(`没有保存：${common['why.64']}。设置没有变`);
  const banner = await screen.findByText(said);
  expect(banner.className).toContain('warn');
  expect(sim.savedRole).toBe(2);
  // 选的还在，可以等重启以后再存
  expect(select().value).toBe('1');
  expect(save().disabled).toBe(false);
  sim.handle = handle;
});
