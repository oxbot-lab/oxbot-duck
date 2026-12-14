// 页面注册表（src/app/pages.ts）：菜单、路由都从它生成。

import { expect, test, vi } from 'vitest';
import { demoRequestOf } from '../src/app/demoUrl';
import { connectEntries, moduleById, MODULES, NAV_GROUPS, pagesBlockedOn, pagesIn, toolModule, toolPath } from '../src/app/pages';
import type { Holder } from '../src/app/screenHold';
import { cameFromOf, holdRules, releaseHolders, screenHolder } from '../src/app/screenHold';
import type { Port } from '../src/transport/transport';
import { sessionFirmware } from '../src/modules/firmware/store';
import { zh } from '../src/i18n/zh';

test('每一页只登记一次、都有名字；不在菜单里的页只能从连接页的入口进', () => {
  const ids = MODULES.map((m) => m.id);
  expect(new Set(ids).size).toBe(ids.length);
  const inMenu = NAV_GROUPS.flatMap((g) => pagesIn(g));
  const notInMenu = MODULES.filter((m) => !inMenu.includes(m));
  expect(notInMenu.map((m) => m.id)).toEqual(['audioBoard', 'usbRecovery']);
  for (const m of notInMenu) {
    expect(m.entry, m.id).toBeDefined();
  }
  for (const m of MODULES) {
    // 菜单上的名字是模块词条里的 nav
    expect('nav' in m.strings.zh && 'nav' in m.strings.en, m.id).toBe(true);
  }
  for (const group of NAV_GROUPS) {
    expect(`navGroup.${group}` in zh, group).toBe(true);
  }
});

test('同一组里顺序号不重复', () => {
  for (const group of NAV_GROUPS) {
    const orders = pagesIn(group).map((m) => m.order);
    expect(new Set(orders).size, group).toBe(orders.length);
  }
});

test('从连接页入口进的页（#/tool/<id>）：只认有入口的；写入音频板、用 USB 救回主控不碰机器鸭的会话，没有规则', () => {
  expect(MODULES.filter((m) => m.entry).map((m) => m.id).sort()).toEqual(['aio45Pins', 'audioBoard', 'audioDev', 'devGuide', 'hostProtocol', 'sound', 'usbRecovery']);
  expect(toolPath(moduleById('audioBoard')!)).toBe('/tool/audioBoard');
  expect(toolModule('audioBoard')?.rule).toBeNull();
  expect(toolModule('usbRecovery')?.rule).toBeNull();
  // 菜单里的固件页经机器鸭的会话：没有入口
  expect(toolModule('firmware')).toBeUndefined();
  expect(toolModule('models')).toBeUndefined();
  expect(toolModule(undefined)).toBeUndefined();
});

test('连接页上不列的页：部署出去的网页用网址打不开，npm run dev 里能打开', () => {
  const hidden = ['devGuide'];
  for (const id of hidden) {
    expect(toolModule(id)?.id, id).toBe(id);
  }
  vi.stubEnv('DEV', false);
  try {
    for (const id of hidden) {
      expect(toolModule(id), id).toBeUndefined();
    }
    expect(toolModule('audioBoard')?.id).toBe('audioBoard');
    expect(toolModule('sound')?.id).toBe('sound');
    // 固件装坏了只有这一页能救：线上一定要打得开
    expect(toolModule('usbRecovery')?.id).toBe('usbRecovery');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('网址上的 ?demo：只有 npm run dev 里连演示', () => {
  expect(demoRequestOf('?demo=ble&walk', true)).toEqual({ port: 'ble', walking: true, dfuFail: false });
  expect(demoRequestOf('?demo', true)).toEqual({ port: 'usb', walking: false, dfuFail: false });
  expect(demoRequestOf('', true)).toBeNull();
  expect(demoRequestOf('?demo=ble&walk', false)).toBeNull();
  expect(demoRequestOf('?demo', false)).toBeNull();
});

test('跳转的状态表（src/app/screenHold.ts 开头）：跳去哪、菜单锁不锁、断开和回连接页锁不锁', () => {
  const held = (id: string, busy: boolean): Holder => ({ module: moduleById(id)!, busy });
  const firmwareBusy = held('firmware', true);
  const firmwareIdle = held('firmware', false);
  type Row = [string, Holder | null, Port | null, string, string | null, string | null, [string | null, string | null, boolean, boolean]];
  const rows: Row[] = [
    // 说明, 谁占着, 连着的连法（没连着 null）, 网址, 开始刷的网址, 记着的来处 → [跳去哪, 从哪来（记在历史记录里，不写进网址）, 菜单锁, 断开和回连接页锁]
    ['没人占、连着：照常', null, 'usb', '/models', null, null, [null, null, false, false]],
    ['没人占、没连着、菜单的页：去连接页，记着从哪来', null, null, '/models', null, null, ['/connect', '/models', true, false]],
    ['没人占、没连着、入口进的页：照常', null, null, '/tool/audioBoard', null, null, [null, null, false, false]],
    ['没人占、连着、入口进的页：照常', null, 'usb', '/tool/audioBoard', null, null, [null, null, false, false]],
    ['没人占、没连着、连接页：照常', null, null, '/connect', null, '/models', [null, null, false, false]],
    ['连接页连上了：回记着的那一页', null, 'usb', '/connect', null, '/models', ['/models', null, false, false]],
    ['连接页蓝牙连上了、记着固件页：回去', null, 'ble', '/connect', null, '/firmware', ['/firmware', null, false, false]],
    ['连接页连上了、没记着：去概览', null, 'usb', '/connect', null, null, ['/overview', null, false, false]],
    ['连接页连上了、记着的不是菜单里的页：去概览', null, 'usb', '/connect', null, '/tool/audioBoard', ['/overview', null, false, false]],
    ['占着不忙、连接页连上了：照样回记着的那一页', firmwareIdle, 'usb', '/connect', null, '/models', ['/models', null, false, false]],
    ['正在刷、在开始刷的网址：不跳，都锁', firmwareBusy, null, '/firmware', '/firmware', null, [null, null, true, true]],
    ['正在刷、在地址栏里改到了别的页（拦不住的）：回开始刷的网址', firmwareBusy, 'usb', '/models', '/firmware', null, ['/firmware', null, true, true]],
    ['入口进的页正在刷、地址栏里改到了连接页：回去，连着也不回记着的页', held('usbRecovery', true), 'usb', '/connect', '/tool/usbRecovery', '/models', ['/tool/usbRecovery', null, true, true]],
    ['占着不忙（板子在 DFU 里）、在它那一页：不跳', firmwareIdle, null, '/firmware', null, null, [null, null, true, false]],
    ['占着不忙、在菜单的别的页：去它那一页', firmwareIdle, null, '/models', null, null, ['/firmware', null, true, false]],
    ['占着不忙、连着：照常', firmwareIdle, 'usb', '/models', null, null, [null, null, false, false]],
    ['占着不忙的不在菜单里（写入音频板）：菜单的页照常回连接页', held('audioBoard', false), null, '/models', null, null, ['/connect', '/models', true, false]],
  ];
  for (const [why, holder, connected, pathname, pinned, cameFrom, [redirect, from, navLocked, leaveLocked]] of rows) {
    expect(holdRules({ holder, connected, pathname, pinned, cameFrom }), why).toEqual({ redirect, from, navLocked, leaveLocked });
  }
});

test('连接页连上了、记着的来处不是菜单里的页：都去概览', () => {
  for (const cameFrom of [null, '', '/connect', '/tool/audioBoard', '/usbRecovery', '/nope', 'https://example.com/']) {
    expect(holdRules({ holder: null, connected: 'usb', pathname: '/connect', pinned: null, cameFrom }).redirect, String(cameFrom)).toBe('/overview');
  }
});

test('历史记录里记着的来处：只认字符串', () => {
  expect(cameFromOf({ from: '/models' })).toBe('/models');
  for (const state of [null, undefined, {}, { from: 3 }, 'x']) {
    expect(cameFromOf(state), JSON.stringify(state)).toBeNull();
  }
});

test('连接页的说明从规则算出来：现在蓝牙下、USB 下所有页都能用', () => {
  expect(pagesBlockedOn('ble').map((m) => m.id)).toEqual([]);
  expect(pagesBlockedOn('usb').map((m) => m.id)).toEqual([]);
});

test('连接页"不连 Oxbot Duck 也能用"的入口：都有标题和说明，浏览器用不了的不列', () => {
  for (const m of MODULES.filter((x) => x.entry)) {
    for (const lang of ['zh', 'en'] as const) {
      expect('entry.title' in m.strings[lang] && 'entry.desc' in m.strings[lang], `${m.id} ${lang}`).toBe(true);
    }
  }
  // Node 里没有 WebUSB：用 USB 救回主控不列
  expect(connectEntries().map((m) => m.id)).toEqual(['sound', 'audioBoard']);
  // 开发文档先不列。用 USB 救回主控一直列着（固件装坏了只有它能救）
  vi.stubGlobal('navigator', { usb: {}, bluetooth: {} });
  try {
    expect(connectEntries().map((m) => m.id)).toEqual(['sound', 'audioBoard', 'usbRecovery']);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('能占住屏幕的模块：词条里都有顶栏用的 hold.label', () => {
  const holders = MODULES.filter((m) => m.hold);
  expect(holders.map((m) => m.id)).toEqual(['audioBoard', 'firmware', 'usbRecovery']);
  for (const m of holders) {
    for (const lang of ['zh', 'en'] as const) {
      expect('hold.label' in m.strings[lang], `${m.id} ${lang}`).toBe(true);
    }
  }
});

test('外壳从登记表问谁占着屏幕：固件刷完板子没回来时占着、不忙；返回连接页以后谁都不占', () => {
  expect(screenHolder()).toBeNull();
  sessionFirmware.use.setState({
    stage: { kind: 'done', hold: true, outcome: { ok: true, seconds: 1, verified: true, status: null }, steps: [], skippedRestart: false, demo: true, walkAll: true, via: 'usb' },
  });
  expect(screenHolder()).toMatchObject({ module: { id: 'firmware' }, busy: false });
  releaseHolders();
  expect(screenHolder()).toBeNull();
});
