// @vitest-environment jsdom
// 连上以后有新版本就弹框（app/UpdateOffers.tsx）：在 jsdom 里照 main.tsx 装起整个 App，连演示的模拟板子，像用户那样点。
// 发布列表换成测试的：演示板子的主控固件（0.1.0-dev bb0d6f1）是旧的一份。
// 几个测试按顺序走，共用一个 App：稍后更新 → 出了更新的版本又弹 → 立即更新。

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
  localStorage.removeItem('oxduck-configurator.updateLater');
  history.replaceState(null, '', '/#/connect');
});

const lists = vi.hoisted(() => ({
  firmware: [
    { version: '0.2.0', commit: '2222222', file: 'new.bin', sha256: '', notes: { zh: ['走路更稳'], en: ['Steadier walking'] } },
    { version: '0.1.0-dev', commit: 'bb0d6f1', file: 'old.bin', sha256: '', notes: { zh: ['第一个版本'], en: ['First release'] } },
  ],
}));

vi.mock('../../src/modules/firmware/releases', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/modules/firmware/releases')>();
  return {
    ...real,
    FIRMWARE_RELEASES: lists.firmware,
    releaseOnBoard: (firmware: string, commit: string) => real.releaseOnBoard(firmware, commit, lists.firmware),
    newerReleases: (firmware: string, commit: string) => real.newerReleases(firmware, commit, lists.firmware),
  };
});

import { App } from '../../src/app/App';
import { createDemoChip, createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import type { MessageKey } from '../../src/i18n';
import { translate, translateIn } from '../../src/i18n';
import type { Port } from '../../src/transport/transport';
import { configureModules, connectDemo, disconnect } from '../../src/store/connect';

const zh = (key: MessageKey) => translate('zh', key);
const zhIn = (ns: string, key: string) => translateIn(ns, key, 'zh');
const offer = (id: string) => screen.findByRole('dialog', { name: zhIn(id, 'update.title') }, { timeout: 5000 });
const later = () => JSON.parse(localStorage.getItem('oxduck-configurator.updateLater') ?? '{}') as Record<string, string>;

/** 断开（有的话）再连上，等外壳画出来 */
async function reconnect(port: Port) {
  await act(() => disconnect());
  await act(() => connectDemo(port));
  await screen.findByRole('button', { name: zh('bar.disconnect') }, { timeout: 5000 });
}

/** 等一会儿，确认没有弹框 */
async function noOffer() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(screen.queryByRole('dialog')).toBeNull();
}

beforeAll(() => {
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

describe('连上以后有新版本就弹框', () => {
  test('主控固件是旧的：弹框写新版本更新了什么；稍后更新以后再连上不再弹', async () => {
    await reconnect('usb');
    const dialog = await offer('firmware');
    expect(dialog.textContent).toContain('Oxbot Duck 0.2.0 (2222222)');
    expect(dialog.textContent).toContain('走路更稳');
    // 板上那一份的说明不列
    expect(dialog.textContent).not.toContain('第一个版本');
    fireEvent.click(screen.getByRole('button', { name: zh('update.later') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(later()).toEqual({ firmware: '0.2.0 2222222' });
    await reconnect('usb');
    await noOffer();
  });

  test('出了更新的版本又弹，跳过的几版都列出来，新的在前；Esc 也是稍后更新', async () => {
    lists.firmware.unshift({ version: '0.3.0', commit: '3333333', file: 'newest.bin', sha256: '', notes: { zh: ['转弯更快'], en: ['Faster turns'] } });
    await reconnect('usb');
    const dialog = await offer('firmware');
    const names = [...dialog.querySelectorAll('h3')].map((h) => h.textContent);
    expect(names).toEqual(['Oxbot Duck 0.3.0 (3333333)', 'Oxbot Duck 0.2.0 (2222222)']);
    expect(dialog.textContent).toContain('转弯更快');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(later()).toEqual({ firmware: '0.3.0 3333333' });
  });

  test('立即更新：去固件页，不记住，这次打开网页不再弹；蓝牙连着也一样', async () => {
    lists.firmware.unshift({ version: '0.4.0', commit: '4444444', file: 'next.bin', sha256: '', notes: { zh: ['站得更稳'], en: ['Steadier standing'] } });
    // 固件页一打开就下载最新的一份：这里用不到，回 404
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    try {
      await reconnect('ble');
      const dialog = await offer('firmware');
      expect(dialog.textContent).toContain('Oxbot Duck 0.4.0 (4444444)');
      fireEvent.click(screen.getByRole('button', { name: zh('update.now') }));
      await waitFor(() => expect(location.hash).toBe('#/firmware'));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(later()).toEqual({ firmware: '0.3.0 3333333' });
      await reconnect('ble');
      await noOffer();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
