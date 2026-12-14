// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { usePlayer } from '../store';
import { readDeviceSerial } from './device';
import { TutorialEntry } from './TutorialEntry';

vi.mock('./device', () => ({ readDeviceSerial: vi.fn() }));

// 跳过三维场景，在页面上显示播放器实际选中的步骤。
vi.mock('../player/Tutorial', () => ({
  Tutorial: () => createElement('output', null, usePlayer((state) => state.timeline.steps[state.stepIndex].id)),
}));

const key = 'oxduck.a1';
const serial = 'AB1234CD5678EF9012345678';
const digest = 'de63dedfe2f4356df5851d1bd998124d1d71b0fb7d3e1194af45acf4e00c6e6b';
// jsdom 没有实现 SubtleCrypto，用 Node 的 Web Crypto 核对真实摘要。
const { webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto');
const usb = () => screen.getByRole('button', { name: /USB/i });
const bluetooth = () => screen.getByRole('button', { name: /蓝牙/ });
const open = () => render(createElement(TutorialEntry));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { serial: {}, bluetooth: {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  vi.mocked(readDeviceSerial).mockReset();
  localStorage.clear();
  usePlayer.getState().goStep(0);
  history.replaceState(null, '', '/assembly-tutorial/index.html#cal-imu');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('已解锁的浏览器直接进入收藏的步骤，未请求设备', async () => {
  vi.stubGlobal('navigator', { userAgent: 'iPhone', maxTouchPoints: 5 });
  localStorage.setItem(key, digest);
  open();
  await screen.findByText('cal-imu');
  expect(location.hash).toBe('#cal-imu');
  expect(readDeviceSerial).not.toHaveBeenCalled();
});

test.each([
  ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', /电脑.{0,10}Chrome/i],
  ['安卓', 'Mozilla/5.0 (Linux; Android 14) Mobile MicroMessenger', /安卓.{0,8}Chrome/i],
] as const)('%s 浏览器没有设备接口时提示换浏览器，并可复制当前章节地址', async (_, userAgent, nextBrowser) => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5, clipboard: { writeText } });
  open();
  expect(screen.getByText(nextBrowser)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '复制本页地址' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(location.href));
  expect(location.hash).toBe('#cal-imu');
  expect(readDeviceSerial).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
});

test.each(['usb', 'ble'] as const)('首次通过 %s 解锁，浏览器只保存主控编号的哈希', async (method) => {
  vi.stubGlobal('navigator', method === 'usb' ? { serial: {} } : { userAgent: 'Android', bluetooth: {} });
  vi.mocked(readDeviceSerial).mockResolvedValue(serial);
  open();
  expect(screen.queryByText('cal-imu')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(readDeviceSerial).not.toHaveBeenCalled();
  const [available, unavailable] = method === 'usb' ? [usb(), bluetooth()] : [bluetooth(), usb()];
  expect(unavailable).toHaveProperty('disabled', true);
  fireEvent.click(available);
  await screen.findByText('cal-imu');
  expect(readDeviceSerial).toHaveBeenCalledExactlyOnceWith(method);
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem(key)).toBe(digest);
  expect(location.hash).toBe('#cal-imu');
});

test('损坏的记录和演示参数都不能解锁，取消后可以换蓝牙重试', async () => {
  localStorage.setItem(key, '1');
  const persist = vi.spyOn(Storage.prototype, 'setItem');
  history.replaceState(null, '', '/assembly-tutorial/index.html?sim=1#cal-imu');
  vi.mocked(readDeviceSerial)
    .mockRejectedValueOnce(new DOMException('取消选择', 'NotFoundError'))
    .mockResolvedValueOnce(serial);
  open();
  fireEvent.click(usb());
  await waitFor(() => expect(bluetooth()).toHaveProperty('disabled', false));
  expect(persist).not.toHaveBeenCalled();
  expect(screen.queryByText('cal-imu')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(bluetooth());
  await screen.findByText('cal-imu');
  expect(vi.mocked(readDeviceSerial).mock.calls).toEqual([['usb'], ['ble']]);
  expect(localStorage.getItem(key)).toBe(digest);
});

test('浏览器禁用本地存储时，本次验证通过后可以阅读，再次打开需要重连', async () => {
  const blocked = () => { throw new DOMException('禁止存储', 'SecurityError'); };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
  vi.mocked(readDeviceSerial).mockResolvedValue(serial);
  const page = open();
  fireEvent.click(usb());
  await screen.findByText('cal-imu');
  page.unmount();
  open();
  expect(usb()).toBeTruthy();
  expect(readDeviceSerial).toHaveBeenCalledTimes(1);
});
