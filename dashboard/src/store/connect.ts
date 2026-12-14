// 连接的流程：选传输层（USB、蓝牙、演示）、连上、断开、自动重连、重启进 DFU。连接和板子的数据写进仓库（duck.ts）。
// 同一时间只有一个会话。仓库里只有这个文件能用 transport/ 和 sim/ 的代码（test/architecture.test.ts 检查）。
// 不放在外壳（app/）里：固件页更新完固件要经 services 自动连回去，services 不能引用外壳。

import { DuckSession } from '../session/session';
import { ProtocolError, ReplyError } from '../protocol/errors';
import { DemoUsb } from '../sim/demoUsb';
import { FakeDuck } from '../sim/fakeDuck';
import type { SimChip, SimHandler } from '../sim/handler';
import type { DfuBus } from '../transport/dfu';
import { webUsbDfuBus } from '../transport/dfu';
import { NotADuckError, requestDuckBluetoothDevice, WebBluetoothTransport } from '../transport/webBluetooth';
import { grantedDuckSerialPorts, isSharedUsbId, requestDuckSerialPort, WebSerialTransport } from '../transport/webSerial';
import type { DiscoveredCompanion } from '../transport/webSocket';
import {
  discoverLanCompanions,
  formatCompanionName,
  LanConnectError,
  LanHttpsMixedContentError,
  normalizeLanEndpoint,
  WebSocketTransport,
} from '../transport/webSocket';
import type { Port, Transport } from '../transport/transport';
import type { DuckState as DuckStateData, LinkError } from './duck';
import { initial, useDuck } from './duck';
import { isBlankSerial, rememberDevice } from './tutorialAccess';

let session: DuckSession | null = null;
/** 用户点了"断开"以后，插上 USB 不再自动连 */
let userDisconnected = false;
/** 发了 BOOTLOADER：接下来的断开是板子重启进 DFU，不算"连接断开了" */
let restartExpected = false;
let autoConnecting: Promise<void> | null = null;
let sessionCounter = Number(import.meta.hot?.data.sessionCounter ?? 0);
interface LanRecovery {
  host: string;
  serial: string;
}
let lanRecovery: LanRecovery | null = null;
/**
 * 连过、没读到 STATUS 的串口：用机器鸭的编号（2E3C:5740），板上却不是机器鸭固件（出厂的 Betaflight）。
 * 自动连不再碰它，不然每次插线、更新固件后等新固件时都去抢它、超时一次。拔插以后 Chrome 给的是新的 SerialPort，又会试一次；
 * 用户在选择框里自己选它照样连
 */
const notDucks = new WeakSet<SerialPort>();
/** 各模块交进来的东西（app 启动时用 configureModules）：演示用的模拟板子怎么回答模块的命令 */
let demoHandlers: readonly SimHandler[] = [];
/** 演示的蓝牙板子上，蓝牙芯片自己的命令（ABF3/ABF4）怎么回答 */
let demoChip: SimChip | null = null;

export function configureModules(modules: { demoHandlers: readonly SimHandler[]; demoChip?: SimChip | null }): void {
  demoHandlers = modules.demoHandlers;
  demoChip = modules.demoChip ?? null;
}

/** 演示模式的 USB 总线（板子重启进 DFU 时出现模拟的引导程序）：整页共用 */
export const demoUsb = new DemoUsb();

/** 现在去哪找 DFU 设备：连着模拟板子时是演示的总线，否则是 WebUSB */
export const dfuBus = (): DfuBus => (useDuck.getState().simulated ? demoUsb : webUsbDfuBus);

export const currentSession = (): DuckSession | null =>
  useDuck.getState().phase === 'reconnecting' ? null : session;

const LAN_HOST_KEY = 'oxduck-configurator.lanHost';

const TAB_LAN_KEY = 'oxduck-configurator.tabLan';

function rememberTabLan(target: LanRecovery | null): void {
  try {
    if (target) globalThis.sessionStorage?.setItem(TAB_LAN_KEY, JSON.stringify(target));
    else globalThis.sessionStorage?.removeItem(TAB_LAN_KEY);
  } catch {
    // Storage may be disabled. Manual connections and live retries still work.
  }
}

function readTabLan(): LanRecovery | null {
  try {
    const record = JSON.parse(globalThis.sessionStorage?.getItem(TAB_LAN_KEY) ?? 'null');
    if (record && typeof record.host === 'string' && normalizeLanEndpoint(record.host).httpBase === record.host
      && typeof record.serial === 'string' && /^[0-9A-F]{24}$/.test(record.serial) && !isBlankSerial(record.serial)) {
      return { host: record.host, serial: record.serial };
    }
  } catch {
    // Ignore malformed or inaccessible storage.
  }
  return null;
}

/** Called before mounting the router so a reload retains its current menu URL. */
export function restoreLanOnReload(): void {
  if (session || lanRecovery) return;
  const navigation = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
  const isReload = navigation?.type === 'reload' || import.meta.hot?.data.restoreLan === true;
  if (import.meta.hot) delete import.meta.hot.data.restoreLan;
  // A new tab opened via window.open may inherit a copy of sessionStorage.
  if (isReload && !new URLSearchParams(location.search).has('demo')) {
    const target = readTabLan();
    if (target) {
      void recoverLan(target, normalizeLanEndpoint(target.host).hostLabel);
      return;
    }
  }
  rememberTabLan(null);
}


export function savedLanHost(): string {
  try {
    return globalThis.localStorage?.getItem(LAN_HOST_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function saveLanHost(host: string): void {
  try {
    const trimmed = host.trim();
    if (trimmed) {
      globalThis.localStorage?.setItem(LAN_HOST_KEY, trimmed);
    }
  } catch {
    /* ignore */
  }
}

export type { DiscoveredCompanion };
export { discoverLanCompanions, formatCompanionName };

function classify(error: unknown): LinkError | null {
  if (error instanceof DOMException && error.name === 'NotFoundError') {
    return null; // 用户在选择框里点了取消
  }
  if (error instanceof NotADuckError) {
    return 'notDuck';
  }
  if (error instanceof LanHttpsMixedContentError) {
    return 'lanHttpsBlocked';
  }
  if (error instanceof LanConnectError) {
    return 'lanFailed';
  }
  if (error instanceof DOMException && (error.name === 'InvalidStateError' || error.name === 'NetworkError')) {
    // Web Serial：串口被别的程序（onboard.py、另一个标签页）占着；Web Bluetooth：连不上
    return error.message.toLowerCase().includes('serial') ? 'portBusy' : 'bleFailed';
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'noReply';
  }
  return 'unknown';
}

class BoardChangedError extends Error {}

/** An interrupted Wi-Fi link must negotiate a fresh OX session before the UI can send commands. */
async function recoverLan(target: LanRecovery, deviceName: string): Promise<void> {
  lanRecovery = target;
  useDuck.setState({ ...initial, phase: 'reconnecting', port: 'lan', deviceName, sessionId: ++sessionCounter });
  for (const delay of [250, 750, 1500]) {
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (lanRecovery !== target) return;
    const error = await open(new WebSocketTransport(target.host), target.host, target);
    if (lanRecovery !== target || error === null) return;
    if (error === 'notDuck') break;
  }
  lanRecovery = null;
  rememberTabLan(null);
  useDuck.setState({ ...initial, error: 'lost' });
}

/** 连上返回 null；连不上返回原因（也写进仓库，连接页显示） */
async function open(transport: Transport, lanHost?: string, recovery?: LanRecovery): Promise<LinkError | null> {
  if (!recovery) {
    await disconnect({ byUser: false });
    useDuck.setState({
      ...initial,
      phase: 'connecting',
      port: transport.port,
      simulated: transport.simulated,
      deviceName: transport.name,
      sessionId: ++sessionCounter,
    });
  }
  let started = false;
  let closed = false;
  // 只有当前的会话能写仓库：被顶掉、正在关的会话迟到的数据丢掉
  const write = (change: Partial<DuckStateData>) => {
    if (session === s) {
      useDuck.setState(change);
    }
  };
  const s = new DuckSession(
    transport,
    {
      info: (info) => {
        if (recovery && info.serial !== recovery.serial) {
          throw new BoardChangedError();
        }
        write({ info });
        // 连上了真的主控板：顺便解锁装配教程，拔了线也能直接看（演示的模拟板子不算）
        if (session === s && !transport.simulated && !isBlankSerial(info.serial)) {
          void rememberDevice(info.serial);
        }
      },
      status: (status) => write({ status }),
      calibration: (calibration) => write({ calibration }),
      debug: (debug) => write({ debug }),
      rc: (rc) => write({ rc }),
      health: (failures) => write({ failures }),
      // 板子重启过、连接没断：上一次开机读到的都不算数了，像新连上一样换一个编号（各页按它存的缓存、结果都作废），
      // INFO、关节表、DEBUG 先清空，会话重读到了再写进来
      rebooted: () => {
        if (session === s) {
          useDuck.setState({ info: null, calibration: null, debug: null, sessionId: ++sessionCounter });
        }
      },
      closed: (error) => {
        closed = true;
        if (session !== s) {
          return;
        }
        if (!started) return; // start() owns handshake failures, including retry attempts.
        session = null;
        const serial = useDuck.getState().info?.serial;
        if (error && !restartExpected && lanHost && serial && !isBlankSerial(serial)) {
          void recoverLan({ host: lanHost, serial }, transport.name);
          return;
        }
        // 板子断开（拔线、蓝牙断了）：回到连接页并说明原因；用户自己断开、板子按要求重启进 DFU 时不提示
        useDuck.setState({ ...initial, sessionId: useDuck.getState().sessionId, error: error && !restartExpected ? 'lost' : null });
        restartExpected = false;
      },
    },
  );
  // 两次连接撞在一起（开发时 StrictMode 把打开页面连演示跑两次、自动连和手动连同时开始）时，上面的 disconnect 两边都没东西可关，
  // 先建的会话已经记在 session 里：关掉它，不然它会一直往仓库里写另一只机器鸭的数据
  const previous = session;
  session = s;
  if (previous) {
    void previous.close().catch(() => {});
  }
  try {
    await s.start();
    if (closed) throw new LanConnectError('Connection closed during handshake');
    if (session === s) {
      started = true;
      if (recovery) lanRecovery = null;
      else if (lanHost) {
        const serial = useDuck.getState().info?.serial;
        if (serial && !isBlankSerial(serial)) {
          rememberTabLan({ host: normalizeLanEndpoint(lanHost).httpBase, serial });
        }
      }
      useDuck.setState({ phase: 'online', companionKind: s.companion?.kind ?? null });
    }
    return null;
  } catch (error) {
    // 被后来的连接顶掉的会话启动失败：仓库已经是后来那个的，不动。
    // 自己的：先放开再关，不然关的时候 closed 回调先把仓库清空，这里的原因（没有回复）就写不进去了
    const mine = session === s;
    if (mine) {
      session = null;
    }
    await s.close().catch(() => {});
    let code = classify(error);
    if (error instanceof BoardChangedError) code = 'notDuck';
    // USB 上第一条请求（INFO）就没回答：机器鸭和 Betaflight 用同一个 USB 编号以后，多半是板上不是机器鸭固件。
    // 回答了却解不出来：板上是别的、或者旧的机器鸭固件（协议版本不兼容）。两种都是重刷
    if ((code === 'noReply' && transport.port === 'usb' && !transport.simulated) || error instanceof ProtocolError) {
      code = 'otherFirmware';
    }
    // 关的这一下里有新连接开始了：仓库已经是它的
    if (!recovery && mine && session === null) {
      useDuck.setState({ ...initial, error: code });
    }
    return code ?? 'unknown';
  }
}

/** 连一个串口；板上不是机器鸭固件就记下来，自动连不再碰它 */
async function openSerial(port: SerialPort): Promise<void> {
  const error = await open(new WebSerialTransport(port));
  if (error === 'otherFirmware' && isSharedUsbId(port)) {
    notDucks.add(port);
  } else if (error === null) {
    notDucks.delete(port);
  }
}

export async function connectUsb(): Promise<void> {
  rememberTabLan(null);
  userDisconnected = false;
  let port: SerialPort;
  try {
    port = await requestDuckSerialPort();
  } catch (error) {
    useDuck.setState({ error: classify(error) });
    return;
  }
  await openSerial(port);
}

export async function connectBle(mode: 'filtered' | 'all'): Promise<void> {
  rememberTabLan(null);
  userDisconnected = false;
  let device: BluetoothDevice;
  try {
    device = await requestDuckBluetoothDevice(mode);
  } catch (error) {
    useDuck.setState({ error: classify(error) });
    return;
  }
  await open(new WebBluetoothTransport(device));
}

export async function connectLan(rawHost: string): Promise<void> {
  rememberTabLan(null);
  userDisconnected = false;
  let transport: WebSocketTransport;
  try {
    transport = new WebSocketTransport(rawHost);
  } catch (error) {
    useDuck.setState({ error: classify(error) });
    return;
  }
  const err = await open(transport, rawHost);
  if (err === null) {
    saveLanHost(rawHost.trim() || transport.name);
  }
}

export async function connectDemo(port: Port, walking = false): Promise<void> {
  userDisconnected = false;
  // 演示的"更新固件"：板子重启进 DFU 时 demoUsb 里出现一个模拟的引导程序，写完以后新固件启动、重新连上
  const onRestartIntoDfu = () => demoUsb.enterDfu(() => void connectDemo('usb'));
  await open(new FakeDuck({ port, walking, handlers: demoHandlers, chip: demoChip ?? undefined, onRestartIntoDfu }));
}

/**
 * 以前授权过的机器鸭插着时，打开页面或插上 USB 就自动连（和 duck-onboard 网页一样）。
 * 试过、不是机器鸭固件的口跳过（notDucks）：一次只试一个口，失败了连接页说明原因
 */
export function autoConnectUsb(): Promise<void> {
  // 页面加载、插线事件、更新固件后等新固件，几处可能同时调用：只连一次
  autoConnecting ??= (async () => {
    if (userDisconnected || session || lanRecovery || !('serial' in navigator)) {
      return;
    }
    const ports = await grantedDuckSerialPorts().catch((): SerialPort[] => []);
    const port = ports.find((p) => !notDucks.has(p));
    if (port && !session && !lanRecovery && !userDisconnected) {
      await openSerial(port);
    }
  })().finally(() => {
    autoConnecting = null;
  });
  return autoConnecting;
}

/** 让板子重启进 DFU（更新固件的第一步）。之后的断开不提示"连接断开了" */
export async function restartIntoDfu(): Promise<void> {
  const s = session;
  if (!s) {
    throw new Error('not connected');
  }
  rememberTabLan(null);
  restartExpected = true;
  try {
    await s.restartIntoDfu();
  } catch (error) {
    // 板子拒绝了（上着力）：它不会重启，下一次断开照常提示。超时的话它可能已经在重启了
    if (error instanceof ReplyError && session === s) {
      restartExpected = false;
    }
    throw error;
  }
}

export async function disconnect({ byUser }: { byUser: boolean } = { byUser: true }): Promise<void> {
  rememberTabLan(null);
  if (byUser) {
    userDisconnected = true;
  }
  const s = session;
  session = null;
  lanRecovery = null;
  restartExpected = false;
  useDuck.setState({ ...initial });
  if (s) {
    await s.close().catch(() => {});
  }
}

// 开发时热更新换掉这个文件：旧的这份里的会话没人管了，会一直占着串口、往仓库里写。先关掉它
if (import.meta.hot) {
  if (import.meta.hot.data.restoreLan) restoreLanOnReload();
  import.meta.hot.dispose((data) => {
    const target = readTabLan();
    data.sessionCounter = sessionCounter;
    if (!target) {
      void disconnect({ byUser: false });
      return;
    }
    // Keep the menu mounted while Vite replaces this module. Close the old
    // client and all pending requests before the replacement negotiates INFO.
    data.restoreLan = true;
    const old = session;
    session = null;
    lanRecovery = null;
    useDuck.setState({ ...initial, phase: 'reconnecting', port: 'lan', deviceName: normalizeLanEndpoint(target.host).hostLabel });
    void old?.close().catch(() => {});
  });
}
