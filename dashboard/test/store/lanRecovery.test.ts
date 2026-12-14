import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Op } from '../../src/protocol/commands';
import { FrameDecoder } from '../../src/protocol/frame';
import * as info from '../../src/protocol/info';
import { pressAction, setPad, standUp, startDriving } from '../../src/modules/drive/store';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { connectLan, currentSession, disconnect, restoreLanOnReload, restartIntoDfu } from '../../src/store/connect';
import { useDuck } from '../../src/store/duck';

const sockets: GatewaySocket[] = [];
let reachable = true;

class GatewaySocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  readonly board = new FakeDuck({ port: 'lan', latency: 'instant' });
  readonly driveFrames: Uint8Array[] = [];

  constructor(readonly url: string) {
    super();
    sockets.push(this);
    void this.board.start({
      data: (bytes) => this.dispatchEvent(new MessageEvent('message', { data: bytes })),
      closed: () => this.dispatchEvent(new Event('close')),
    });
    queueMicrotask(() => {
      this.readyState = reachable ? 1 : 3;
      this.dispatchEvent(new Event(reachable ? 'open' : 'error'));
    });
  }

  send(bytes: Uint8Array) {
    for (const frame of new FrameDecoder().feed(bytes)) {
      if (frame.opcode === Op.DRIVE) this.driveFrames.push(frame.payload);
    }
    void this.board.write(bytes);
  }

  close() {
    this.readyState = 3;
    this.board.unplug();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('WebSocket', GatewaySocket);
  sockets.length = 0;
  reachable = true;
});

afterEach(async () => {
  await disconnect();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a lost LAN link negotiates a new session at the same URL and never replays queued commands', async () => {
  await connectLan('wss://duck.example:9000');
  const oldSession = currentSession()!;
  const oldId = useDuck.getState().sessionId;
  const pending = oldSession.request(Op.STATUS);
  const queuedDrive = oldSession.request(Op.DRIVE, Uint8Array.of(1));
  sockets[0]!.close();
  await expect(pending).rejects.toThrow();
  await expect(queuedDrive).rejects.toThrow();
  expect(currentSession()).toBeNull();
  expect(useDuck.getState()).toMatchObject({ phase: 'reconnecting', status: null });
  await vi.advanceTimersByTimeAsync(500);
  expect(sockets).toHaveLength(2);
  expect(sockets[1]!.url).toBe(sockets[0]!.url);
  expect(useDuck.getState().phase).toBe('online');
  expect(useDuck.getState().sessionId).toBeGreaterThan(oldId);
  expect(sockets[1]!.board.received.get(Op.INFO)).toBe(1);
  expect(sockets[1]!.board.received.has(Op.DRIVE)).toBe(false);
  await expect(oldSession.request(Op.DRIVE)).rejects.toThrow();
  await expect(oldSession.companion!.call('health')).rejects.toThrow('closed');
});

test('drive loop on the recovered session starts disarmed with centered sticks and no action', async () => {
  await connectLan('duck.local');
  const stopOld = startDriving(currentSession()!, useDuck.getState().sessionId);
  standUp();
  setPad({ forward: 1 });
  pressAction(1);
  await vi.advanceTimersByTimeAsync(120);
  expect(sockets[0]!.driveFrames.some((frame) => frame[0] && frame[1] && frame[2])).toBe(true);
  sockets[0]!.close();
  await vi.advanceTimersByTimeAsync(500);
  const stopNew = startDriving(currentSession()!, useDuck.getState().sessionId);
  try {
    await vi.advanceTimersByTimeAsync(120);
    expect(sockets[1]!.driveFrames.length).toBeGreaterThan(0);
    expect(sockets[1]!.driveFrames.every((frame) => frame.every((value) => value === 0))).toBe(true);
  } finally {
    stopOld();
    stopNew();
  }
});

test('a different AIO45 at the old address is rejected before starting the new session', async () => {
  await connectLan('duck.local');
  sockets[0]!.close();
  const decode = info.decodeInfo;
  vi.spyOn(info, 'decodeInfo').mockImplementation((data) => ({ ...decode(data), serial: '123456789ABC000000000001' }));
  await vi.advanceTimersByTimeAsync(4000);
  expect(sockets).toHaveLength(2);
  expect(sockets[1]!.board.received.size).toBe(1);
  expect(currentSession()).toBeNull();
  expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'lost' });
});

test('explicit disconnect cancels retry and a persistent outage ends after bounded attempts', async () => {
  await connectLan('duck.local');
  sockets[0]!.close();
  await disconnect();
  await vi.advanceTimersByTimeAsync(4000);
  expect(sockets).toHaveLength(1);
  expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: null });
  await connectLan('duck.local');
  reachable = false;
  sockets[1]!.close();
  await vi.advanceTimersByTimeAsync(4000);
  expect(sockets).toHaveLength(5);
  expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'lost' });
});

function mockReload() {
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('location', { search: '' });
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as PerformanceNavigationTiming]);
  return storage;
}

const tabKey = 'oxduck-configurator.tabLan';

test('only the successful manual LAN handshake creates a reload record, using the canonical address', async () => {
  const storage = mockReload();
  reachable = false;
  await connectLan('duck.local');
  expect(storage.size).toBe(0);
  reachable = true;
  await connectLan('wss://duck.local:9443/ws/bridge');
  const recorded = storage.get(tabKey)!;
  expect(JSON.parse(recorded)).toEqual({ host: 'https://duck.local:9443', serial: useDuck.getState().info?.serial });
  await disconnect();
  expect(storage.size).toBe(0);
  storage.set(tabKey, recorded); // Snapshot passed to the next document on reload.
  restoreLanOnReload();
  restoreLanOnReload();
  expect(useDuck.getState().phase).toBe('reconnecting'); // Before the router's first render.
  expect(currentSession()).toBeNull();
  await vi.advanceTimersByTimeAsync(500);
  expect(sockets).toHaveLength(3);
  expect(useDuck.getState().phase).toBe('online');
  expect(sockets[2]!.url).toBe('wss://duck.local:9443/ws/bridge');
  expect(sockets[2]!.board.received.has(Op.DRIVE)).toBe(false);
  await restartIntoDfu().catch(() => {});
  expect(storage.size).toBe(0);
});

test('reload checks the recorded identity and forgets the target on cancellation, mismatch or a fresh tab', async () => {
  const storage = mockReload();
  const record = JSON.stringify({ host: 'http://duck.local:8080', serial: '123456789ABC000000000001' });
  storage.set(tabKey, record);
  restoreLanOnReload();
  await disconnect();
  await vi.advanceTimersByTimeAsync(3000);
  expect(storage.size).toBe(0);
  expect(sockets).toHaveLength(0);
  storage.set(tabKey, record);
  restoreLanOnReload();
  await vi.advanceTimersByTimeAsync(3000);
  expect(storage.size).toBe(0);
  expect(useDuck.getState()).toMatchObject({ phase: 'idle', error: 'lost' });
  expect(sockets[0]!.board.received).toEqual(new Map([[Op.INFO, 1]]));
  storage.set(tabKey, record);
  vi.mocked(performance.getEntriesByType).mockReturnValue([{ type: 'navigate' } as PerformanceNavigationTiming]);
  restoreLanOnReload();
  expect(storage.size).toBe(0);
  await vi.advanceTimersByTimeAsync(3000);
  expect(sockets).toHaveLength(1);
});
