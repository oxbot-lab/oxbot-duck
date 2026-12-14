// @vitest-environment jsdom
// Embedded hardware cards, hot-plug detection and companion RPC behavior.

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  localStorage.setItem('oxduck-configurator.lang', 'zh');
});

import { createDemoHandlers, registerModuleStrings } from '../../src/app/pages';
import type { CompanionHealth, CompanionTofStatus } from '../../src/modules/perception/logic';
import { forwardObstacleMm, tofZoneTone } from '../../src/modules/perception/logic';
import { PerceptionPage } from '../../src/modules/perception/PerceptionPage';
import { defaultServices, ServicesProvider } from '../../src/services';
import { configureModules, connectDemo, disconnect } from '../../src/store/connect';

beforeAll(() => {
  registerModuleStrings();
  configureModules({ demoHandlers: createDemoHandlers() });
});

afterEach(async () => {
  cleanup();
  await disconnect();
});

test('tofZoneTone 与 forwardObstacleMm 按距离与状态码准确分级（滤除 <50 mm 窗框串扰并兼容 ST 远距状态码）', () => {
  expect(tofZoneTone(0, 5)).toBe('invalid');
  expect(tofZoneTone(29, 5)).toBe('invalid');
  expect(tofZoneTone(80, 5)).toBe('invalid');
  expect(tofZoneTone(180, 255)).toBe('invalid');
  expect(tofZoneTone(180, 5)).toBe('danger');
  expect(tofZoneTone(310, 4)).toBe('near');
  expect(tofZoneTone(420, 9)).toBe('near');
  expect(tofZoneTone(900, 5)).toBe('mid');
  expect(tofZoneTone(1870, 13)).toBe('far');

  const sample: CompanionTofStatus = {
    bus: 3,
    alive: true,
    detail: 'VL53L5CX',
    ranging: true,
    resolution: 4,
    hz: 15,
    error: null,
    frame: {
      resolution: 4,
      distances_mm: Array.from({ length: 16 }, (_, i) => 300 + i * 20),
      statuses: Array.from({ length: 16 }, () => 5),
      nearest_mm: 310,
      min_any_mm: 300,
      obstacle_ahead: false,
      age_ms: 12,
    },
  };
  expect(forwardObstacleMm(sample)).toBe(310);
});

test('控制页在 USB 直连时隐藏感知区，在局域网显示检测到的外围设备', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  await act(() => connectDemo('usb'));
  const view = render(
    <QueryClientProvider client={qc}>
      <ServicesProvider value={defaultServices}>
        <PerceptionPage />
      </ServicesProvider>
    </QueryClientProvider>,
  );
  expect(view.container.childElementCount).toBe(0);

  await act(() => connectDemo('lan'));
  view.rerender(
    <QueryClientProvider client={qc}>
      <ServicesProvider value={defaultServices}>
        <PerceptionPage />
      </ServicesProvider>
    </QueryClientProvider>,
  );

  expect(await screen.findByText('RK3566 感知核心与串口链路')).toBeTruthy();
  expect(await screen.findByText('Oxbot Duck · demo')).toBeTruthy();
  expect(await screen.findByRole('grid', { name: '多区激光测距矩阵（VL53L5CX）' })).toBeTruthy();

  const settings = view.container.querySelector('details')!;
  expect(settings.open).toBe(false);
  expect(settings.contains(screen.getByRole('grid'))).toBe(false);
  fireEvent.click(settings.querySelector('summary')!);
  expect(settings.open).toBe(true);

  // 相机与 ToF 分别使用自己的安装方向。改变其中一个时，另一个保留原值。
  expect(screen.getByRole('button', { name: /多区激光测距矩阵（VL53L5CX）.*旋转 180°/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /头部第一视角相机（IMX219）.*旋转 90°/ }));
  expect(await screen.findByRole('button', { name: /头部第一视角相机（IMX219）.*旋转 180°/ })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /多区激光测距矩阵（VL53L5CX）.*旋转 180°/ }));
  expect(await screen.findByRole('button', { name: /多区激光测距矩阵（VL53L5CX）.*旋转 270°/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: /头部第一视角相机（IMX219）.*旋转 180°/ })).toBeTruthy();

  // 触发 4 秒双麦降噪录音自检
  fireEvent.click(screen.getByRole('button', { name: '开始 4 秒录音' }));
  await waitFor(() => {
    expect(screen.getByText(/峰值 -3\.2 dBFS/)).toBeTruthy();
  });

  // 扫描附近 Wi-Fi
  fireEvent.click(screen.getByRole('button', { name: '扫描附近 Wi-Fi' }));
  expect(await screen.findByText('Oxbot-Field-2.4G')).toBeTruthy();
});

test('硬件卡跟随网关检测结果，后台关闭视频与查询订阅', async () => {
  await act(() => connectDemo('lan'));
  const companion = defaultServices.session()!.companion!;
  const health = await companion.call<CompanionHealth>('health');
  const rpc = vi.spyOn(companion, 'call');
  Object.defineProperty(companion, 'httpBase', { value: 'http://robot.local:8080' });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const sid = defaultServices.duck.getState().sessionId;
  const key = ['perception', 'health', sid];
  const frameKey = ['perception', 'tof', sid];
  const absent = {
    ...health,
    camera: { ...health.camera, available: false, bound: false },
    tof: { ...health.tof, alive: false, ranging: false, frame: null },
    audio: { ...health.audio, available: false },
    system: { ...health.system, wifi_available: false, wifi_ssid: null, wifi_signal: null },
  };
  qc.setQueryData(key, absent);
  const panel = (visible: boolean) => (
    <QueryClientProvider client={qc}>
      <ServicesProvider value={defaultServices}><PerceptionPage visible={visible} /></ServicesProvider>
    </QueryClientProvider>
  );
  const view = render(panel(true));
  expect(await screen.findByText('RK3566 感知核心与串口链路')).toBeTruthy();
  expect(screen.queryByText('扫描附近 Wi-Fi')).toBeNull();
  expect(screen.queryByText('开始 4 秒录音')).toBeNull();
  expect(screen.queryByRole('heading', { name: /VL53L5CX/ })).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(rpc.mock.calls.some(([op]) => op === 'tof_frame')).toBe(false);

  await act(() => { qc.setQueryData(key, { ...absent, camera: health.camera, system: { ...absent.system, wifi_available: true } }); });
  expect(await screen.findByRole('img', { name: /IMX219/ })).toBeTruthy();
  expect(screen.getByText('扫描附近 Wi-Fi')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: /VL53L5CX/ })).toBeNull();

  await act(() => { qc.setQueryData(key, { ...absent, tof: health.tof, audio: health.audio }); });
  expect(await screen.findByRole('grid', { name: /VL53L5CX/ })).toBeTruthy();
  expect(screen.getByText('开始 4 秒录音')).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByText('扫描附近 Wi-Fi')).toBeNull();

  await act(() => { qc.setQueryData(key, health); });
  expect(await screen.findByRole('img', { name: /IMX219/ })).toBeTruthy();
  view.rerender(panel(false));
  expect(view.container.childElementCount).toBe(0);
  expect(qc.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(0);
  expect(qc.getQueryCache().find({ queryKey: frameKey })?.getObserversCount()).toBe(0);
});
