// @vitest-environment jsdom
// 外壳和几个页面，在 jsdom 里照 main.tsx 把整个 App 装起来，连演示的模拟板子，像用户那样点：
// 地址栏的网址、点断开、浏览器的后退、刷写时锁住、换了连接页面上的草稿就没了、从入口进的页连上机器鸭不重新装。
// 规矩本身（谁占着屏幕、跳去哪）在 test/route.test.ts 逐行核对；这里核对外壳、页面真的照着做。
// 几个测试按顺序走，共用一个 App 和一份历史记录，每个开头自己把连接、页面摆好。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

// 在路由建起来之前（import 之前）：用 ?demo 打开概览，页面用中文
vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
  history.replaceState(null, '', '/?demo#/overview');
});

import { App } from '../../src/app/App';
import { createDemoChip, createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import { Op } from '../../src/protocol/commands';
import { isLimp } from '../../src/protocol/status';
import type { MessageKey, Vars } from '../../src/i18n';
import { translate, translateIn } from '../../src/i18n';
import { useAudioWriter } from '../../src/modules/audioBoard/store';
import { common } from '../../src/modules/developerDocs/strings';
import { makeFirmwareImage } from '../../src/modules/firmware/sim';
import { strings as modelStrings } from '../../src/modules/models/strings';
import { claimBoard } from '../../src/services/board';
import { configureModules, connectDemo, disconnect } from '../../src/store/connect';
import { useDuck } from '../../src/store/duck';
import { makeOnnx } from '../helpers';
import { router } from '../../src/app/router';

// 固件页"更新到最新"下载的那一份换成小的演示固件：真的那份 28 万多字节，演示的引导程序写得慢
const DEMO_RELEASE_IMAGE = makeFirmwareImage({ bytes: 24000 });
vi.mock('../../src/modules/firmware/releases', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/firmware/releases')>();
  const { makeFirmwareImage: make } = await import('../../src/modules/firmware/sim');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', make({ bytes: 24000 }) as Uint8Array<ArrayBuffer>));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  return { ...real, FIRMWARE_RELEASES: [{ version: '0.1.0-dev', commit: 'bb0d6f1', file: 'demo.bin', sha256 }] };
});

const zh = (key: MessageKey, vars?: Vars) => translate('zh', key, vars);
const zhIn = (ns: string, key: string) => translateIn(ns, key, 'zh');
const slow = { timeout: 8000 };
/** 地址栏上域名后面的部分 */
const address = () => location.href.slice(location.origin.length);
const button = (name: string) => screen.getByRole('button', { name });
const findButton = (name: string) => screen.findByRole('button', { name }, { timeout: 5000 });
const nav = () => screen.getByRole('navigation', { name: zh('bar.pages') });
/** 菜单里那一项：能点是链接，锁着是 aria-disabled 的 span */
const navItem = (id: string) => within(nav()).getByText(zhIn(id, 'nav')).closest('.nav-item') as HTMLElement;
/** 等到那一页真的画出来（菜单上是当前页，按需加载的页面代码也到了）：只看网址不够，网址先变，页面后到 */
const shown = (id: string) =>
  waitFor(() => {
    expect(location.hash).toBe(`#/${id}`);
    expect(navItem(id).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByText(zh('loading'))).toBeNull();
  }, slow);
const openFromNav = async (id: string) => {
  fireEvent.click(navItem(id));
  await shown(id);
};
const online = () => useDuck.getState().phase === 'online';
/** 等连接页出来（看 USB 那张卡片的标题） */
const connectShown = () => screen.findByRole('heading', { name: zh('connect.usb.title') }, { timeout: 5000 });

/** 连上演示的 USB 机器鸭，打开菜单里的那一页 */
async function onPage(id: string) {
  if (!online()) {
    await act(() => connectDemo('usb'));
  }
  await findButton(zh('bar.disconnect'));
  await openFromNav(id);
}

/** 打开从入口进的页（#/tool/<id>），等页面真的画出来 */
async function openTool(id: string) {
  await act(() => router.navigate(`/tool/${id}`));
  await waitFor(() => {
    expect(location.hash).toBe(`#/tool/${id}`);
    expect(screen.queryByText(zh('loading'))).toBeNull();
  }, slow);
}

/** 按浏览器的后退，等它真的退了（popstate）；之后被拉回哪一页由调用的地方看 */
async function pressBack() {
  const popped = new Promise((resolve) => addEventListener('popstate', resolve, { once: true }));
  await act(async () => {
    history.back();
    await popped;
  });
}

/**
 * 在地址栏里手改井号后面的网址（浏览器加一条历史记录，发 popstate）。这种 React Router 拦不住，开发时会警告一句，这里不打出来。
 * 这条历史记录 React Router 不知道是第几条，之后后退经过它也拦不住，所以用它的测试放在后退的测试后面
 */
async function typeAddress(hash: string) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const popped = new Promise((resolve) => addEventListener('popstate', resolve, { once: true }));
  await act(async () => {
    location.hash = hash;
    await popped;
  });
  warn.mockRestore();
}

/** 页面本身（外壳的 main 里最后一个）：换了一个就是页面被卸下、重新装了 */
const pageRoot = () => screen.getByRole('main').lastElementChild;

/** 点顶栏的"断开"，等连接页出来 */
async function clickDisconnect() {
  fireEvent.click(button(zh('bar.disconnect')));
  await connectShown();
}

beforeAll(() => {
  // 和 main.tsx 一样
  registerModuleStrings();
  configureModules({ demoHandlers: createDemoHandlers(), demoChip: createDemoChip() });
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

describe('地址栏和断开', () => {
  test('用 ?demo 打开：连上演示，网址上不留 ?demo（断开以后刷新不会又进演示）', async () => {
    await findButton(zh('bar.disconnect'));
    expect(useDuck.getState().simulated).toBe(true);
    expect(address()).toBe('/#/overview');
  });

  test('点断开回连接页，网址只有 #/connect；从连接页再连上，回到刚才那页', async () => {
    await onPage('receiver');
    await clickDisconnect();
    expect(address()).toBe('/#/connect');
    await act(() => connectDemo('usb'));
    await findButton(zh('bar.disconnect'));
    expect(address()).toBe('/#/receiver');
  });

  test('换页：标签页的标题写这一页的名字，页面回到顶上；连接页只写 Oxbot Duck', async () => {
    await onPage('receiver');
    expect(document.title).toBe(`${zhIn('receiver', 'nav')} · ${zh('app.title')}`);
    document.documentElement.scrollTop = 500;
    await onPage('sound');
    await waitFor(() => expect(document.title).toBe(`${zhIn('sound', 'nav')} · ${zh('app.title')}`));
    expect(document.documentElement.scrollTop).toBe(0);
    await clickDisconnect();
    await waitFor(() => expect(document.title).toBe(zh('app.title')));
  });

  test('断开以后按浏览器的后退：还在连接页，网址干净', async () => {
    await onPage('sound');
    await clickDisconnect();
    // 后退到的是菜单里的页（声音），没连着又跳回连接页
    await pressBack();
    await waitFor(() => expect(address()).toBe('/#/connect'));
    expect(screen.getByRole('heading', { name: zh('connect.usb.title') })).toBeTruthy();
  });
});

describe('板上是什么固件（INFO）', () => {
  test('固件页写出板上的版本，演示板子不是网页发布的那一份；板子、序列号在概览上', async () => {
    await onPage('firmware');
    const info = useDuck.getState().info;
    expect(info).toMatchObject({ firmware: '0.1.0-dev', commit: 'bb0d6f16', board: 'flow-aio45' });
    expect(screen.getByText('0.1.0-dev (bb0d6f1)')).toBeTruthy();
    const other = zhIn('firmware', 'fw.release.other').split('{')[0]!;
    expect(screen.getByText((text) => text.startsWith(other))).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\{\w+\}/); // 词条里的占位都填上了
    // 概览上是版本和序列号的尾号
    await openFromNav('overview');
    expect(screen.getByText('0.1.0-dev (bb0d6f1)')).toBeTruthy();
    expect(screen.getByText(/8899AABB/)).toBeTruthy();
  });

  test('命令表里没有的功能，菜单上锁着并写出原因；有的照常', async () => {
    await onPage('overview');
    const info = useDuck.getState().info;
    if (!info) {
      throw new Error('the demo duck answers INFO');
    }
    // GPS 插座设成开发板的板子：命令表里没有 SOUND
    const commands = Object.fromEntries(Object.entries(info.commands).filter(([n]) => Number(n) !== Op.SOUND));
    act(() => useDuck.setState({ info: { ...info, commands } }));
    expect(navItem('sound').classList.contains('locked')).toBe(true);
    expect(within(navItem('sound')).getByText(zh('blocker.firmware'))).toBeTruthy();
    expect(navItem('calibration').classList.contains('locked')).toBe(false);
    act(() => useDuck.setState({ info }));
    expect(navItem('sound').classList.contains('locked')).toBe(false);
  });

});

describe('菜单上标的数', () => {
  test('模型：空着的、装着旧版本的动作有几个就标几（演示板子：九个空着）', async () => {
    await onPage('overview');
    const badge = await waitFor(() => {
      const el = navItem('models').querySelector('.nav-badge');
      expect(el?.textContent).toBe('9');
      return el!;
    }, slow);
    expect(badge.getAttribute('title')).toContain('9');
    expect(badge.getAttribute('title')).not.toMatch(/\{\w+\}/);
    // 别的页不标
    expect(navItem('firmware').querySelector('.nav-badge')).toBeNull();
  });
});

describe('按位置列的动作', () => {
  test('模型页按位置列出板上的模型，动作和走路模型都能删；走路删了说站不起来，从文件装回位置 0；控制页只给手动做的动作按钮', async () => {
    await onPage('models');
    // 演示板子：走路 0、啄地 1、起身 3
    const remove = (action: MessageKey) => `${zhIn('models', 'models.remove')} ${zh(action)}`;
    await findButton(remove('action.pick'));
    expect(button(remove('action.getup'))).toBeTruthy();
    // 删掉走路模型：那一行说站不起来，"安装"能按
    fireEvent.click(button(remove('action.walk')));
    const noWalk = modelStrings.zh['models.noWalk'];
    await screen.findByText(noWalk, undefined, slow);
    expect(button(`${zhIn('models', 'models.install')} ${zh('action.walk')}`)).toHaveProperty('disabled', false);
    // 用"自己训练的动作"装回来（演示板子各页共用，后面的控制页要站起）：文件名是 walk_ 开头，就当走路，装到位置 0、那一格说它空着，
    // 只问歪了怎么办；装好了提示没了，按钮变成"再装一次"，提醒第一次试要扶着
    fireEvent.click(screen.getByText(modelStrings.zh['own.title']));
    const walk = new File([makeOnnx() as Uint8Array<ArrayBuffer>], 'walk_test.onnx');
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [walk] } });
    await screen.findByText(modelStrings.zh['models.emptySlot'].replace('{n}', '0'));
    expect(screen.queryByRole('group', { name: modelStrings.zh['q.start'] })).toBeNull();
    expect(screen.getByRole('group', { name: modelStrings.zh['q.tilt'] })).toBeTruthy();
    fireEvent.click(button(modelStrings.zh['own.install']));
    await findButton(remove('action.walk'));
    expect(screen.queryByText(noWalk)).toBeNull();
    expect(await findButton(modelStrings.zh['own.again'])).toBeTruthy();
    expect(screen.getByText(modelStrings.zh['own.firstTry'])).toBeTruthy();
    await openFromNav('drive');
    // 啄地是手动做的：有按钮，没站起来时按不了；起身是摔倒以后做的，没有按钮
    const pick = await findButton(zh('action.pick'));
    expect(pick).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: zh('action.getup') })).toBeNull();
  });
});

describe('模型页：每个模型怎么跑、自己训练的动作回答五个问题', () => {
  test('板上的啄地展开"详细"说成五句话；自己训练的照啄地填好，每一项都看得见，不能搭配的灰着', async () => {
    const zm = modelStrings.zh;
    await onPage('models');
    fireEvent.click(await findButton(`${zm['models.details']} ${zh('action.pick')}`));
    expect(screen.getByText(zm['say.cue.clock'].replace('{s}', '4'))).toBeTruthy();
    expect(screen.getByText(zm['say.end.time'].replace('{s}', '3.6'))).toBeTruthy();
    expect(screen.getByText(zm['say.mouth'].replace('{s}', '1.6'))).toBeTruthy();
    expect(screen.getByText(zm['say.tilt.limpOrGetUp'].replace('{d}', '55'))).toBeTruthy();
    fireEvent.click(button(`${zm['models.hideDetails']} ${zh('action.pick')}`));
    expect(screen.queryByText(zm['say.end.time'].replace('{s}', '3.6'))).toBeNull();

    // "自己训练的动作"默认收着，展开；文件名是 pick_ 开头：先照啄地填
    const fold = screen.getByText(zm['own.title']).closest('details')!;
    if (!fold.open) {
      fireEvent.click(screen.getByText(zm['own.title']));
    }
    const pick = new File([makeOnnx() as Uint8Array<ArrayBuffer>], 'pick_test.onnx');
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [pick] } });
    const pressed = (group: string) => within(screen.getByRole('group', { name: group })).getByRole('button', { pressed: true }).textContent;
    await screen.findByRole('group', { name: zm['q.start'] });
    expect(pressed(zm['q.start'])).toBe(zm['start.hand']);
    expect(pressed(zm['q.cue'])).toBe(zm['cue.clock']);
    expect(pressed(zm['q.end'])).toBe(zm['end.time']);
    expect(pressed(zm['q.tilt'])).toBe(zm['tilt.limpOrGetUp']);
    // 以前藏起来的数都摆出来了
    expect(screen.getByLabelText(zm['cue.clockSeconds'])).toHaveProperty('value', '4');
    expect(screen.getByLabelText(zm['end.seconds'])).toHaveProperty('value', '3.6');
    expect(screen.getByLabelText(zm['q.mouth'])).toHaveProperty('value', '1.6');
    expect(screen.getByLabelText(zm['tilt.deg'])).toHaveProperty('value', '55');
    // 改做几秒，一圈几秒不跟着变
    fireEvent.change(screen.getByLabelText(zm['end.seconds']), { target: { value: '3.7' } });
    expect(screen.getByLabelText(zm['cue.clockSeconds'])).toHaveProperty('value', '4');
    // 张嘴在"高级"里，不在问题里
    expect(screen.getByLabelText(zm['q.mouth']).closest('details')?.querySelector('summary')?.textContent).toBe(zm['own.advanced']);
    // 从站着开始的改成"站稳了"：至少做几秒默认 1 秒，旁边说为什么要填
    expect(screen.queryByText(zm['end.minHint'])).toBeNull();
    fireEvent.click(button(zm['end.stood']));
    expect(screen.getByLabelText(zm['end.min'])).toHaveProperty('value', '1');
    expect(screen.getByText(zm['end.minHint'])).toBeTruthy();
    fireEvent.click(button(zm['end.time']));
    // 摔倒了自己做：不能"开关开着一直做"；开关开着一直做：只能站稳了算完
    fireEvent.click(button(zm['cue.hold']));
    expect(button(zm['end.time'])).toHaveProperty('disabled', true);
    expect(pressed(zm['q.end'])).toBe(zm['end.stood']);
    fireEvent.click(button(zm['start.fall']));
    expect(button(zm['cue.hold'])).toHaveProperty('disabled', true);
    expect(pressed(zm['q.cue'])).toBe(zm['cue.none']);
  });
});

describe('遥控器页', () => {
  test('换开关在遥控器页上，菜单里没有单独的开关页', async () => {
    await onPage('receiver');
    expect(await screen.findByRole('heading', { name: zhIn('receiver', 'controls.title') }, slow)).toBeTruthy();
    expect(screen.getByRole('heading', { name: zhIn('receiver', 'bind.title') })).toBeTruthy();
    expect(within(nav()).queryByText('开关')).toBeNull();
  });
});

describe('控制页', () => {
  test('上着力时换页先问一声：留下（Esc 也是）还在这一页、还站着；点菜单、后退都拦住；松力并离开才走；顶栏的松力上着力时才是红的', async () => {
    await onPage('drive');
    // 控制循环收到第一份回复以后"站起"才能按
    const stand = await findButton(zhIn('drive', 'drive.stand'));
    await waitFor(() => expect(stand).toHaveProperty('disabled', false), slow);
    // 松着力时顶栏的"松力"是浅灰的，站起来以后是红的
    const stop = () => button(zh('bar.stop'));
    expect(stop().className).toContain('calm');
    fireEvent.click(stand);
    await screen.findByText(zhIn('drive', 'drive.byThis'), undefined, slow);
    await waitFor(() => expect(stop().className).not.toContain('calm'));
    const page = pageRoot();
    const dialog = () => screen.findByRole('alertdialog', undefined, slow);

    fireEvent.click(navItem('overview'));
    fireEvent.click(within(await dialog()).getByRole('button', { name: zhIn('drive', 'leave.stay') }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(location.hash).toBe('#/drive');
    expect(pageRoot()).toBe(page);
    expect(isLimp(useDuck.getState().status!)).toBe(false);

    await pressBack();
    await dialog();
    await waitFor(() => expect(location.hash).toBe('#/drive'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(pageRoot()).toBe(page);

    fireEvent.click(navItem('overview'));
    fireEvent.click(within(await dialog()).getByRole('button', { name: zhIn('drive', 'leave.limp') }));
    await shown('overview');
    await waitFor(() => expect(isLimp(useDuck.getState().status!)).toBe(true), slow);
    await waitFor(() => expect(stop().className).toContain('calm'));
    // 松着时不问
    await openFromNav('drive');
    await openFromNav('overview');
  }, 15000);
});

describe('占住屏幕', () => {
  test('正在写音频板：回连接页锁着，后退拦住、页面不重新装；写完放开', async () => {
    await onPage('receiver');
    await openTool('audioBoard');
    act(() => useAudioWriter.setState({ running: { progress: null, stopping: false } }));
    expect(button(zh('bar.backToConnect'))).toHaveProperty('disabled', true);
    const page = pageRoot();
    await pressBack();
    await waitFor(() => expect(location.hash).toBe('#/tool/audioBoard'));
    expect(pageRoot()).toBe(page);
    act(() => useAudioWriter.setState({ running: null }));
    expect(button(zh('bar.backToConnect'))).toHaveProperty('disabled', false);
    // 写完了照常后退，回到菜单里的页
    await pressBack();
    await shown('receiver');
  });

  test('更新固件：板子重启进 DFU、连接断开，一直停在固件页；新固件连上以后放开', async () => {
    // 页面下载跟网页发布的最新一份：jsdom 里没有服务器，给它那份小的演示固件（文件开头 vi.mock 的清单）
    vi.stubGlobal('fetch', async () => new Response(DEMO_RELEASE_IMAGE as Uint8Array<ArrayBuffer>));
    await onPage('firmware');
    const install = button(zhIn('firmware', 'fw.install'));
    await waitFor(() => expect(install).toHaveProperty('disabled', false), slow);
    fireEvent.click(install);

    // 板子重启进 DFU，连接断开，等用户选 DFU 设备
    await findButton(zhIn('firmware', 'fw.pickDfu'));
    const page = pageRoot();
    expect(online()).toBe(false);
    expect(address()).toBe('/#/firmware');
    expect(button(zh('bar.backToConnect'))).toHaveProperty('disabled', true);
    expect(navItem('overview').getAttribute('aria-disabled')).not.toBeNull();
    // 锁着的菜单、按钮说的是正在做什么
    const reason = zh('bar.navLocked', { job: zhIn('firmware', 'hold.label') });
    expect(navItem('overview').title).toBe(reason);
    expect(button(zh('bar.backToConnect')).title).toBe(reason);
    // 后退拦住了：页面没重新装
    await pressBack();
    await waitFor(() => expect(location.hash).toBe('#/firmware'));
    expect(pageRoot()).toBe(page);

    // 演示里选设备不弹 Chrome 的选择框
    fireEvent.click(button(zhIn('firmware', 'fw.pickDfu')));
    await waitFor(() => expect(button(zh('bar.disconnect'))).toHaveProperty('disabled', false), slow);
    expect(address()).toBe('/#/firmware');
    expect(navItem('overview').tagName).toBe('A');
    vi.unstubAllGlobals();
  }, 15000);

  test('正在刷时在地址栏里改了网址（拦不住）：拉回开始刷的那一页', async () => {
    await onPage('overview');
    await openTool('audioBoard');
    act(() => useAudioWriter.setState({ running: { progress: null, stopping: false } }));
    await typeAddress('#/overview');
    await waitFor(() => expect(location.hash).toBe('#/tool/audioBoard'));
    act(() => useAudioWriter.setState({ running: null }));
    await act(() => router.navigate('/overview'));
    await shown('overview');
  });
});

describe('页面上的草稿', () => {
  test('用 USB 救回主控页选的文件：回连接页再进来就没了', async () => {
    await onPage('overview');
    await clickDisconnect();
    // jsdom 里没有 WebUSB，连接页不列这个入口：在地址栏里打开
    const open = async () => {
      await typeAddress('#/tool/usbRecovery');
      await waitFor(() => expect(address()).toBe('/#/tool/usbRecovery'));
      return screen.findByText(zhIn('usbRecovery', 'how.title'));
    };
    await open();
    const file = new File([makeFirmwareImage({ bytes: 24000 }) as Uint8Array<ArrayBuffer>], 'duck.bin');
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [file] } });
    await screen.findByText('duck.bin');
    fireEvent.click(button(zh('bar.backToConnect')));
    await connectShown();
    await open();
    expect(screen.queryByText('duck.bin')).toBeNull();
    fireEvent.click(button(zh('bar.backToConnect')));
    await connectShown();
  });
});

describe('板子正忙', () => {
  test('别的页正在用板子：舵机设置页说是哪一页，扫描是灰的；用完照常', async () => {
    await onPage('servoSetup');
    const scan = () => button(zhIn('servoSetup', 'scan'));
    const banner = zh('busy.board', { job: zhIn('firmware', 'nav') });
    // 刚连上时板子的状态还没读到，扫描本来就是灰的：先等它能点
    await waitFor(() => expect(scan()).toHaveProperty('disabled', false), slow);
    let release!: () => void;
    act(() => {
      release = claimBoard('firmware')!;
    });
    screen.getByText(banner);
    expect(scan()).toHaveProperty('disabled', true);
    act(() => release());
    expect(screen.queryByText(banner)).toBeNull();
    expect(scan()).toHaveProperty('disabled', false);
  });
});

describe('从入口进的页', () => {
  test('未连接时从一个开发文档入口阅读四章，浏览器后退回到上一章', async () => {
    await onPage('overview');
    await clickDisconnect();
    // 连接页上先不列开发文档、看演示：从网址打开
    expect(screen.queryByText(zhIn('devGuide', 'entry.title'))).toBeNull();
    expect(screen.queryByRole('button', { name: zh('connect.demoUsb') })).toBeNull();
    await act(() => router.navigate('/tool/devGuide'));
    for (const id of ['devGuide', 'audioDev', 'aio45Pins', 'hostProtocol']) {
      const name = zhIn(id, 'nav');
      // 点标题下面的目录：正文里也有链到别的章的
      const contents = await screen.findByRole('navigation', { name: common.contents[0] });
      fireEvent.click(within(contents).getByRole('link', { name }));
      await screen.findByRole('heading', { name });
      expect(location.hash).toBe(`#/tool/${id}`);
      expect(online()).toBe(false);
    }
    await pressBack();
    await screen.findByRole('heading', { name: zhIn('aio45Pins', 'nav') });
    fireEvent.click(button(zh('bar.backToConnect')));
    await connectShown();
  });

  test('没连机器鸭时首页直接链接到装配教程，正在连接时禁用入口', async () => {
    await onPage('overview');
    await clickDisconnect();
    const tutorial = screen.getByRole('link', { name: (name) => name.startsWith(zh('connect.assembly')) });
    expect(tutorial).toHaveProperty('href', new URL('/assembly-tutorial/index.html', location.origin).href);
    expect(tutorial).toHaveProperty('target', '');
    act(() => useDuck.setState({ phase: 'connecting' }));
    expect(tutorial.hasAttribute('href')).toBe(false);
    expect(tutorial.getAttribute('aria-disabled')).toBe('true');
    act(() => useDuck.setState({ phase: 'idle' }));
    expect(tutorial.hasAttribute('href')).toBe(true);
  });

  test('连上机器鸭不换外壳，页面不重新装；回连接页时连着就去概览', async () => {
    await onPage('overview');
    await clickDisconnect();
    fireEvent.click(screen.getByText(zhIn('audioBoard', 'entry.title')));
    await waitFor(() => expect(address()).toBe('/#/tool/audioBoard'));
    expect(screen.queryByRole('navigation', { name: zh('bar.pages') })).toBeNull();
    const page = await waitFor(() => {
      const el = pageRoot();
      expect(el).not.toBeNull();
      return el;
    });

    await act(() => connectDemo('usb'));
    expect(online()).toBe(true);
    expect(address()).toBe('/#/tool/audioBoard');
    expect(pageRoot()).toBe(page);
    expect(screen.queryByRole('navigation', { name: zh('bar.pages') })).toBeNull();

    fireEvent.click(button(zh('bar.backToConnect')));
    await waitFor(() => expect(address()).toBe('/#/overview'));
  });
});

describe('控制主界面的感知设备', () => {
  test('USB 直连只显示运动控制；有网关时在同一页直接显示感知设备，旧书签也到控制页', async () => {
    await act(() => connectDemo('usb'));
    await onPage('drive');
    expect(within(nav()).queryByText(zhIn('perception', 'nav'))).toBeNull();
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.queryByText(zhIn('perception', 'standalone.title'))).toBeNull();
    await act(() => connectDemo('lan'));
    await act(() => router.navigate('/perception'));
    expect(await screen.findByRole('grid')).toBeTruthy();
    expect(location.hash).toBe('#/drive');
    expect(navItem('drive').getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: zhIn('drive', 'drive.stand') })).toBeTruthy();
    await openFromNav('overview');
  });

  test('局域网重连期间保留控制地址，恢复后重新探测设备', async () => {
    await act(() => connectDemo('lan'));
    await act(() => router.navigate('/drive/perception'));
    expect(await screen.findByRole('grid')).toBeTruthy();
    act(() => useDuck.setState({ phase: 'reconnecting' }));
    expect((await screen.findByRole('status')).textContent).toBe(zh('link.lanRetry'));
    expect(location.hash).toBe('#/drive');
    expect(screen.queryByRole('grid')).toBeNull();
    act(() => useDuck.setState({ phase: 'online' }));
    expect(await screen.findByRole('grid')).toBeTruthy();
    expect(location.hash).toBe('#/drive');
    await openFromNav('overview');
  });
});
