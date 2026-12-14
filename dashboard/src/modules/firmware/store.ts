// 刷机器鸭固件进行到哪个阶段（stage）。两页各有一份（createFirmwareFlash），互不影响：
// 菜单里的"主控固件更新"（经连着的机器鸭更新到最新）用 sessionFirmware；连接页入口的"用 USB 救回主控"（模块 usbRecovery，
// 按住 BOOT 插线进 DFU）自己建一份。选的文件和"同意"的勾是页面上的草稿，点开始时才交给 start。
//
// 放在仓库里，因为更新的过程中板子会断开 USB（重启进 DFU），连接回到"没连接"，
// 这时外壳按 hold 继续显示那一页，直到新固件连上，或者用户看完结果点"知道了"。
// 连接、找 DFU 设备都经页面交进来的服务（services）：演示模式时服务给的是模拟的引导程序，
// 走的是同一套 flow.ts 和 transport/dfu.ts。

import type { StoreApi, UseBoundStore } from 'zustand';
import { create } from 'zustand';
import type { BoardReason } from '../../protocol/errors';
import type { DuckStatus } from '../../protocol/status';
import type { DuckServices } from '../../services';
import type { DfuBus, DfuPhase, DfuUsbDevice } from '../../transport/dfu';
import { claimBoard } from '../../services/board';
import type { ScreenHold } from '../types';
import type { DuckConnection } from '../../services/connection';
import type { FlashEnv, FlashStep, ImageProblem } from './flow';
import { checkImage, chipClientOf, FlashError, flashFirmware, flashOverBluetooth, looksWalkAll, sha256Hex } from './flow';
import type { FirmwareRelease } from './releases';
import { firmwareReleaseName, firmwareReleaseUrl } from './releases';

export interface FirmwareImage {
  /** 要刷的字节：选的 .bin 本身 */
  bytes: Uint8Array;
  /** 文件名；演示固件是 null，页面显示"演示固件" */
  fileName: string | null;
  sha256: string;
  /** 固件镜像的问题（flow.ts 的 checkImage）；能刷是 null */
  problem: ImageProblem | null;
  /** 看起来是"走路 + 全部动作"固件：要先同意改 EOPB0。不是的就是别的固件，刷完不等机器鸭 */
  walkAll: boolean;
}

export type FlashOutcome =
  | {
      ok: true;
      seconds: number;
      verified: boolean;
      /** 新固件的第一份 STATUS；null 是没等到（要拔插一次 USB） */
      status: DuckStatus | null;
    }
  | {
      ok: false;
      /**
       * refused：板子拒绝重启（why 是它说的原因）；noDfu：没找到 DFU 设备；notInDfu：板子重启回了原来的固件；mismatch：读回不一样；other：USB 出错；
       * bleStart、bleWrite：经蓝牙刷，没能开始、断在一半（result 是蓝牙芯片的结果码，null 是没回答）
       */
      code: 'refused' | 'noDfu' | 'notInDfu' | 'mismatch' | 'bleStart' | 'bleWrite' | 'other';
      address: number | null;
      result: number | null;
      why: BoardReason | null;
      detail: string;
    };

export interface FlashProgress {
  phase: DfuPhase;
  done: number;
  total: number;
}

/** 等 DFU 设备时的样子 */
interface DfuWait {
  /** 等用户点"选择 DFU 设备" */
  needsPick: boolean;
  /** 从什么时候开始等 DFU 设备（performance.now()），页面显示等了几秒 */
  dfuWaitSince: number | null;
  /** 用户打开了选择框，但列表里没有 DFU 设备（或者取消了）：板子多半没进 DFU */
  pickEmpty: boolean;
}

/** 一次刷写的经过：正在刷和刷完都要显示步骤 */
interface FlashRun {
  /** 这次走过的步骤，按顺序 */
  steps: FlashStep[];
  /** 这次没有连着的板子，跳过了"重启进 DFU" */
  skippedRestart: boolean;
  /** 这次更新是演示（模拟板子和模拟引导程序） */
  demo: boolean;
  /** 刷的是机器鸭固件（walk-all）：启动以后等它连上。不是的话写完就算完 */
  walkAll: boolean;
  /** 经 USB（ROM DFU）还是经蓝牙（板上蓝牙芯片写） */
  via: 'usb' | 'ble';
}

/**
 * 更新固件到了哪个阶段。只有这几种，页面和外壳按它判断，不再拼好几个开关：
 * - idle：平常，没在刷；
 * - flashing：正在刷，一直显示固件页，不能离开；等 DFU 设备、进度这些只有这时候有；
 * - done：刷完了（成功或失败），结果留着直到点"知道了"。hold：板子没回来（菜单里的固件页没连着时也一直显示它）。
 */
export type FirmwareStage =
  | { kind: 'idle' }
  | (FlashRun & DfuWait & { kind: 'flashing'; progress: FlashProgress | null })
  | (FlashRun & { kind: 'done'; outcome: FlashOutcome; hold: boolean });

type Flashing = Extract<FirmwareStage, { kind: 'flashing' }>;

export interface FirmwareState {
  stage: FirmwareStage;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 第一次走到找 DFU 设备的那一步：开始计时 */
const waitSince = (step: string, since: number | null): number | null =>
  (step === 'findDfu' || step === 'pickDfu') && since === null ? performance.now() : since;

/** 选的文件变成要刷的镜像（看开头是不是向量表） */
export async function readImage(file: Uint8Array, fileName: string | null): Promise<FirmwareImage> {
  return { bytes: file, fileName, sha256: await sha256Hex(file), problem: checkImage(file), walkAll: looksWalkAll(file) };
}

/** 跟网页一起发布的机器鸭固件：下载、核对 sha256，变成要刷的镜像。没下载下来或者对不上是 null */
export async function downloadFirmwareRelease(release: FirmwareRelease): Promise<FirmwareImage | null> {
  try {
    const response = await fetch(firmwareReleaseUrl(release), { cache: 'no-cache' });
    if (!response.ok) {
      return null;
    }
    const image = await readImage(new Uint8Array(await response.arrayBuffer()), firmwareReleaseName(release));
    return image.sha256 === release.sha256 ? image : null;
  } catch {
    return null;
  }
}

/** 经蓝牙只能刷机器鸭固件：刷完要经蓝牙透传和它说话；别的固件要用 USB */
export const bluetoothCanFlash = (image: FirmwareImage): boolean => image.walkAll;

/** 新固件启动后重新连上：真板靠"授权过的串口自动连"，演示里模拟的新板子自己连上 */
async function waitForFirmware(services: DuckServices, timeoutMs: number, demo: boolean): Promise<DuckStatus | null> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const s = services.duck.getState();
    if (s.phase === 'online' && s.status) {
      return s.status;
    }
    if (!demo && s.phase === 'idle') {
      await services.autoConnectUsb();
    }
    await sleep(250);
  }
  return null;
}

/** 经蓝牙刷完：读 STATUS 恢复以后，等一份新的（刷写期间板子在 ROM 里，读不到 STATUS） */
async function waitForNewStatus(services: DuckServices, before: DuckStatus | null, timeoutMs: number): Promise<DuckStatus | null> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const s = services.duck.getState();
    if (s.phase === 'online' && s.status && s.status !== before) {
      return s.status;
    }
    await sleep(250);
  }
  return null;
}

function failure(error: unknown): FlashOutcome {
  return {
    ok: false,
    code: error instanceof FlashError ? error.code : 'other',
    address: error instanceof FlashError ? error.address : null,
    result: error instanceof FlashError ? error.result : null,
    why: error instanceof FlashError ? error.why : null,
    detail: error instanceof Error ? error.message : String(error),
  };
}

/** 一页的刷写：状态和操作 */
export interface FirmwareFlash {
  /** 页面用它订阅状态（use(选择器)），外壳经 hold 读 */
  readonly use: UseBoundStore<StoreApi<FirmwareState>>;
  /**
   * 页面把 useServices() 和选的文件交进来：板子断开、页面切走以后流程照样用它们。连着机器鸭时先让它重启进 DFU
   * （经蓝牙连着就交给蓝牙芯片写），没连着就直接等 DFU 设备。consent：用户同意了（walk-all 固件会改 EOPB0）
   */
  start(services: DuckServices, image: FirmwareImage | null, consent: boolean): Promise<void>;
  /**
   * 页面上"选择 DFU 设备"按钮的点击：必须在点击里直接调用，Chrome 才肯弹出列表。
   * 列表是空的或者用户取消了：不算失败，接着等（多半是板子没进 DFU，页面提示按住 BOOT 键插线）。
   */
  pickDfu(): Promise<void>;
  /** 看完结果、"返回连接页"：回到平常。正在刷时不动 */
  dismiss(): void;
  /** 外壳问"占不占屏幕"（模块约定的 ScreenHold） */
  readonly hold: ScreenHold;
}

/**
 * owner：刷写时独占板子用的名字（模块 id，别的页说"某某页正在用板子"）。
 * keepResult：刷完板子没回来时也占着屏幕（不忙），菜单里的固件页要它：没连着时外壳不然就换成连接页，结果看不到了；
 * 入口进的页不用，结果就在那一页上
 */
export function createFirmwareFlash({ owner, keepResult }: { owner: string; keepResult: boolean }): FirmwareFlash {
  const use = create<FirmwareState>()(() => ({ stage: { kind: 'idle' } }));
  /** 正在刷：板子不在原来的样子，别的流程（另一次刷写、装模型）都不能开始 */
  const running = () => use.getState().stage.kind === 'flashing';

  /** 只在正在刷时改：刷完以后迟到的回调不会把结果盖掉 */
  const updateFlashing = (patch: (f: Flashing) => Partial<Flashing>): void =>
    use.setState((s) => (s.stage.kind === 'flashing' ? { stage: { ...s.stage, ...patch(s.stage) } } : s));

  /** 等 DFU 设备的样子 */
  const updateWait = (patch: Partial<DfuWait>): void => use.setState((s) => (s.stage.kind === 'flashing' ? { stage: { ...s.stage, ...patch } } : s));

  /** 刷完：留下结果和走过的步骤 */
  const finish = (outcome: FlashOutcome, hold: boolean): void =>
    use.setState((s) => {
      if (s.stage.kind !== 'flashing') {
        return s;
      }
      const { steps, skippedRestart, demo, walkAll, via } = s.stage;
      return { stage: { kind: 'done', outcome, hold, steps, skippedRestart, demo, walkAll, via } };
    });

  // ---------- 选 DFU 设备要一次新的点击 ----------

  let pick: { resolve(d: DfuUsbDevice): void; reject(e: unknown): void } | null = null;
  /** 这次更新去哪找 DFU 设备：开始时定下来（板子断开以后就看不出是不是演示了） */
  let bus: DfuBus | null = null;

  const pickDfu = async (): Promise<void> => {
    const waiting = pick;
    if (!waiting || !bus) {
      return;
    }
    try {
      // request() 在第一个 await 之前就调用了，还在这次点击里
      waiting.resolve(await bus.request());
    } catch {
      updateWait({ pickEmpty: true });
    }
  };

  /**
   * 等 DFU 设备：用户点按钮选，或者它自己出现（以前授权过、用户按 BOOT 键插线进了 DFU）。
   * 板子重启回了原来的固件（串口又连上了）就是没进 DFU，直接报 notInDfu；5 分钟都没等到报 noDfu。
   */
  const waitForPick = (services: DuckServices, granted: () => Promise<DfuUsbDevice | null>): Promise<DfuUsbDevice> => {
    updateWait({ needsPick: true, pickEmpty: false });
    return new Promise<DfuUsbDevice>((resolve, reject) => {
      let done = false;
      const settle = (fn: () => void) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          fn();
        }
      };
      const timer = setTimeout(() => settle(() => reject(new FlashError('noDfu'))), 5 * 60000);
      const poll = setInterval(() => {
        if (services.duck.getState().phase === 'online') {
          settle(() => reject(new FlashError('notInDfu')));
          return;
        }
        void granted().then((d) => d && settle(() => resolve(d)), () => {});
      }, 500);
      pick = {
        resolve: (d) => settle(() => resolve(d)),
        reject: (e) => settle(() => reject(e)),
      };
    }).finally(() => {
      pick = null;
      updateWait({ needsPick: false });
    });
  };

  // ---------- 刷写 ----------

  /** 经蓝牙更新：蓝牙一直连着，不用占着这一页等 USB */
  const startBleFlash = async (services: DuckServices, session: DuckConnection, image: FirmwareImage, demo: boolean): Promise<void> => {
    const chip = chipClientOf(session.chip);
    use.setState({
      stage: {
        kind: 'flashing',
        steps: [],
        skippedRestart: false,
        demo,
        walkAll: image.walkAll,
        via: 'ble',
        progress: null,
        needsPick: false,
        dfuWaitSince: null,
        pickEmpty: false,
      },
    });
    const t0 = performance.now();
    try {
      if (!chip) {
        throw new FlashError('bleStart');
      }
      const before = services.duck.getState().status;
      const result = await flashOverBluetooth(
        image.bytes,
        { link: session, chip, waitForFirmware: (ms) => waitForNewStatus(services, before, ms) },
        {
          step: (step) => updateFlashing((f) => ({ steps: f.steps.includes(step) ? f.steps : [...f.steps, step] })),
          progress: (phase, done, total) => updateFlashing(() => ({ progress: { phase, done, total } })),
        },
      );
      // 芯片校验过（107 回了 0 或者进度到 100）
      finish({ ok: true, seconds: (performance.now() - t0) / 1000, verified: true, status: result.status }, false);
    } catch (error) {
      finish(failure(error), false);
    }
  };

  const flashWith = async (services: DuckServices, image: FirmwareImage): Promise<void> => {
    // 开始时连着的是模拟板子，就是演示
    const demo = services.duck.getState().simulated;
    const session = services.session();
    if (session?.port === 'ble') {
      if (bluetoothCanFlash(image)) {
        await startBleFlash(services, session, image, demo);
      }
      return;
    }
    const connected = session !== null;
    const dfu = services.dfuBus();
    bus = dfu;
    use.setState({
      stage: {
        kind: 'flashing',
        steps: [],
        skippedRestart: !connected,
        demo,
        walkAll: image.walkAll,
        via: 'usb',
        progress: null,
        needsPick: false,
        dfuWaitSince: null,
        pickEmpty: false,
      },
    });

    const grantedDfu = () => dfu.granted();
    const env: FlashEnv = {
      restartIntoDfu: connected ? () => services.restartIntoDfu() : null,
      grantedDfu,
      chooseDfu: () => waitForPick(services, grantedDfu),
      waitForFirmware: (ms) => waitForFirmware(services, ms, demo),
    };
    const t0 = performance.now();
    try {
      const result = await flashFirmware(image.bytes, env, {
        step: (step) =>
          updateFlashing((f) => ({ steps: f.steps.includes(step) ? f.steps : [...f.steps, step], dfuWaitSince: waitSince(step, f.dfuWaitSince) })),
        progress: (phase, done, total) => updateFlashing(() => ({ progress: { phase, done, total } })),
      });
      const outcome: FlashOutcome = { ok: true, seconds: (performance.now() - t0) / 1000, verified: result.verified, status: result.status };
      // 新固件连上了就不用占着这一页；没连上（或者刷的是别的固件）就占着，留着结果
      finish(outcome, result.status === null);
    } catch (error) {
      // 还连着板子（比如它拒绝重启）就不用占着这一页
      finish(failure(error), services.session() === null);
    }
  };

  const start = async (services: DuckServices, image: FirmwareImage | null, consent: boolean): Promise<void> => {
    if (!image || image.problem || running() || (image.walkAll && !consent)) {
      return;
    }
    // 更新途中板子重启、连接断开，到新固件连上（或者确定连不上）才放开
    const release = claimBoard(owner);
    if (!release) {
      return;
    }
    try {
      await flashWith(services, image);
    } finally {
      release();
    }
  };

  const dismiss = () => use.setState((s) => (s.stage.kind === 'flashing' ? s : { stage: { kind: 'idle' } }));

  const hold: ScreenHold = {
    get: () => {
      const { stage } = use.getState();
      return stage.kind === 'flashing' ? { busy: true } : keepResult && stage.kind === 'done' && stage.hold ? { busy: false } : null;
    },
    subscribe: (listener) => use.subscribe(listener),
    release: dismiss,
  };

  return { use, start, pickDfu, dismiss, hold };
}

/** 菜单里的"主控固件更新"这一页的那一份 */
export const sessionFirmware = createFirmwareFlash({ owner: 'firmware', keepResult: true });
