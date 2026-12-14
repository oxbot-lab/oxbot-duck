// 一次连接：打开传输 → 读 INFO（什么固件、哪只机器鸭、有哪些命令）→ 读一次状态、关节标定和 DEBUG → 按端点的节奏轮询 STATUS。
// 板子重启过、连接没断（蓝牙上主控重启，板上蓝牙芯片一直连着）：连上时读到的 INFO、DEBUG、关节表就都是上一次开机的。
// 认出来有两种：网页发了 BOOTLOADER、板子答应了（经蓝牙更新固件），或者 STATUS 里的开机时间（now_ms）变小了（掉电、看门狗）。
// 认出来就告诉仓库（rebooted），再读一遍这三样。
// 这里只有连接本身要的命令：INFO、STATUS、CALIBRATE 的"读正在用的"（关节表，好几页要用）、DEBUG（开机自检、模型指纹、主频，好几页要用）、RC、松力、重启进 DFU。
// 功能模块的命令（标定、读舵机、声音、模型……）由模块自己编解码，经 request() 发；页面不直接碰 BridgeClient。

import type { LinkStats } from '../link/bridgeClient';
import { BridgeClient } from '../link/bridgeClient';
import type { Calibration } from '../protocol/calibration';
import { decodeJointTable, JOINT_TABLE_REQUEST } from '../protocol/calibration';
import type { Opcode } from '../protocol/commands';
import { Op } from '../protocol/commands';
import { ClosedError, TimeoutError } from '../protocol/errors';
import type { DuckDebug } from '../protocol/debug';
import { decodeDebug } from '../protocol/debug';
import type { DuckInfo } from '../protocol/info';
import { decodeInfo } from '../protocol/info';
import type { RcSnapshot } from '../protocol/rc';
import { decodeRc } from '../protocol/rc';
import type { DuckStatus } from '../protocol/status';
import { decodeStatus } from '../protocol/status';
import type { ChipChannel, CompanionChannel, Port, Transport } from '../transport/transport';

export interface PortTiming {
  timeoutMs: number;
  statusEveryMs: number;
  rcEveryMs: number;
  /** 模块轮询一件进行中的事（比如标定采样的进度）多久一次 */
  pollEveryMs: number;
  /** 模块连续读一份大回复（比如 15 个舵机）多久一次 */
  bulkEveryMs: number;
  /** 网页当遥控器时 DRIVE 多久发一次：固件 250 ms 没收到就让机器鸭停步，1 秒松力 */
  driveEveryMs: number;
}

/**
 * 每种端点的节奏。按端点不同的时间都写在这里，模块用 session.timing 取，不自己按 usb / ble 分。
 * - USB：12 Mbit/s，STATUS 来回几毫秒，100 ms 一次。
 * - 蓝牙：STATUS 96 字节，Mac 上以 100 ms 的间隔实测来回中位数 60 ms、95% 在 93 ms 以内
 *   ；这里 300 ms 一次、超时放宽到 1.5 秒。读舵机一次回 268 字节，连续读放慢到 1.5 秒一次。
 * - DRIVE：USB 50 ms 一次；蓝牙 100 ms 一次。回复就是一份 STATUS，控制页暂停会话的轮询，不另外读。
 */
export const PORT_TIMING: Record<Port, PortTiming> = {
  usb: { timeoutMs: 400, statusEveryMs: 100, rcEveryMs: 200, pollEveryMs: 250, bulkEveryMs: 500, driveEveryMs: 50 },
  ble: { timeoutMs: 1500, statusEveryMs: 300, rcEveryMs: 900, pollEveryMs: 400, bulkEveryMs: 1500, driveEveryMs: 100 },
  lan: { timeoutMs: 600, statusEveryMs: 100, rcEveryMs: 250, pollEveryMs: 250, bulkEveryMs: 500, driveEveryMs: 50 },
};

/** 连续这么多次读不到状态，就认为连接出问题了（页面提示，但不主动断开） */
export const STALE_AFTER_FAILURES = 3;

export interface SessionListener {
  /** 读到的 INFO：连上时一次，板子重启过（rebooted）以后再来一次 */
  info(info: DuckInfo): void;
  status(status: DuckStatus): void;
  calibration(calibration: Calibration | null): void;
  /** DEBUG：走路模型的自检误差、指纹、权重格式，和主频。连上时、板子重启过以后、走路模型变了以后读；没读到是 null */
  debug(debug: DuckDebug | null): void;
  rc(rc: RcSnapshot): void;
  health(consecutiveFailures: number): void;
  /**
   * 板子重启过，连接没断：之前读到的 INFO、DEBUG、关节表都是上一次开机的了。
   * 会话接着重读，读到了照样经 info、calibration、debug 交出来（没读到就等下一份 STATUS 再试）
   */
  rebooted?(): void;
  closed(error: unknown): void;
}

export type Interest = 'rc';

export interface RequestOptions {
  /** 板子要多干活的命令在端点的超时上加这么多 */
  extraMs?: number;
  /** 直接给超时（比如擦除片外 Flash 这种长的）；给了就不看 extraMs */
  timeoutMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class DuckSession {
  readonly client: BridgeClient;
  readonly timing: PortTiming;
  private readonly interests = new Map<Interest, number>();
  private running = false;
  private lastRcAt = 0;
  private failures = 0;
  private paused = 0;
  /** 正在读的这一轮（状态、遥控）：暂停轮询要等它读完 */
  private round: Promise<unknown> = Promise.resolve();
  /** 上一份 STATUS 里板子的开机时间：变小了就是板子重启过 */
  private lastNowMs: number | null = null;
  /** 发了 BOOTLOADER，板子答应了（或者没回答，可能已经在重启了）：下一份 STATUS 是重启以后的 */
  private restartSent = false;
  /** 板子重启过，还没重读到这次开机的 INFO */
  private rereadPending = false;
  /** 正在重读 INFO、关节表、DEBUG */
  private rereading: Promise<void> | null = null;
  /** 上一份 STATUS 里走路模型（位置 0）的状态：变了就是换过、清过走路模型 */
  private lastWalkModel: number | null = null;
  /** DEBUG 里走路模型的指纹、自检误差过时了，下一份 STATUS 时重读 */
  private debugStale = false;
  private debugReading: Promise<void> | null = null;
  private companionChannel: CompanionChannel | null = null;

  constructor(
    readonly transport: Transport,
    private readonly listener: SessionListener,
  ) {
    this.timing = PORT_TIMING[transport.port];
    this.client = new BridgeClient((bytes) => transport.write(bytes), this.timing.timeoutMs);
  }

  get port(): Port {
    return this.transport.port;
  }

  /** 一问一答的统计。模块经 services 的 DuckConnection 读它，不直接碰 client */
  get stats(): LinkStats {
    return this.client.stats;
  }

  /** 板上蓝牙芯片自己的通道；USB 连接没有。模块经 DuckConnection 拿，不直接碰 transport */
  get chip(): ChipChannel | null {
    return this.transport.chip ?? null;
  }

  /** RK3566 感知扩展网关通道；直连主控板时是 null */
  get companion(): CompanionChannel | null {
    return this.companionChannel;
  }

  async start(): Promise<void> {
    await this.transport.start({
      data: (chunk) => this.client.feed(chunk),
      closed: (error) => {
        this.running = false;
        this.client.close();
        this.listener.closed(error);
      },
    });
    this.companionChannel = this.transport.companion ?? (await this.transport.probeCompanion?.()) ?? null;
    this.running = true;
    // 第一条请求没有回答就当作连错了设备（比如别的蓝牙串口、板上不是机器鸭固件），让调用方断开并提示
    this.listener.info(decodeInfo(await this.client.request(Op.INFO)));
    this.takeStatus(await this.readStatus());
    this.listener.calibration(await this.readCalibration());
    this.listener.debug(await this.readDebug());
    void this.loop();
  }

  async close(): Promise<void> {
    this.running = false;
    this.client.close();
    await this.transport.close();
  }

  /** 页面在显示时登记"我要这份数据"，离开时注销；没人要的数据不轮询，省蓝牙的带宽 */
  want(interest: Interest): () => void {
    this.interests.set(interest, (this.interests.get(interest) ?? 0) + 1);
    return () => this.interests.set(interest, Math.max(0, (this.interests.get(interest) ?? 1) - 1));
  }

  /**
   * 暂停会话自己的轮询（状态、遥控），等正在读的那一轮读完才返回；返回恢复的函数。
   * 经蓝牙更新固件时用：板子在 ROM 里不认这些帧；Oxbot Duck 蓝牙固件忙着刷写时转发机器鸭的大回复（STATUS 五百多字节）
   * 就断开，回几十字节的没事（2026-11-24 在真板上反复见过）。板子重启以后正在重读的（DEBUG 480 字节）也要等它读完
   */
  async pausePolling(): Promise<() => void> {
    this.paused += 1;
    await this.round;
    await this.rereading;
    let resumed = false;
    return () => {
      if (!resumed) {
        resumed = true;
        this.paused -= 1;
      }
    };
  }

  /** 松力：排到队首。停止原因记为 8，哪个口发的都一样 */
  stop(): Promise<Uint8Array> {
    return this.client.request(Op.DISARM, new Uint8Array(), { urgent: true });
  }

  /** BOOTLOADER：板子回 OK 以后断开 USB、重启进 ROM DFU。上着力时回 NOT_NOW / WALKING。只有 USB */
  async restartIntoDfu(): Promise<void> {
    await this.client.request(Op.BOOTLOADER, new TextEncoder().encode('DFU!'), { timeoutMs: 1000 });
  }

  /**
   * 功能模块发自己的命令（编解码在模块里），不用每加一个命令就给会话加一个方法。
   * 超时默认按端点（USB 0.4 秒、蓝牙 1.5 秒），extraMs 给板子要多干活的命令加时间。
   */
  request(opcode: Opcode, payload: Uint8Array = new Uint8Array(), { extraMs = 0, timeoutMs }: RequestOptions = {}): Promise<Uint8Array> {
    const reply = this.client.request(opcode, payload, { timeoutMs: timeoutMs ?? this.timing.timeoutMs + extraMs });
    if (opcode === Op.BOOTLOADER) {
      // 经蓝牙更新固件：板子重启进 ROM，蓝牙不断，刷完从新固件启动。刚开机就刷时开机时间不一定比刷之前小，所以不靠它认。
      // 没回答也当它在重启：真没重启的话，只是多读一遍
      void reply.then(
        () => (this.restartSent = true),
        (error: unknown) => {
          if (error instanceof TimeoutError) {
            this.restartSent = true;
          }
        },
      );
    }
    return reply;
  }

  /** 重新读一次关节标定（保存或恢复出厂以后，正在用的关节表变了） */
  async refreshCalibration(): Promise<void> {
    this.listener.calibration(await this.readCalibration());
  }

  /** 模块读到的 STATUS（控制页每次 DRIVE 的回复就是一份）交给全局：会话的轮询暂停时，各页看到的状态照样是新的 */
  publishStatus(status: DuckStatus): void {
    this.takeStatus(status);
  }

  /**
   * 每一份 STATUS（自己轮询的、模块交来的）都从这里过：发过 BOOTLOADER 以后的第一份，或者开机时间比上一份小，
   * 就是板子重启过、连接没断。先告诉仓库，再交出这份状态，然后重读这次开机的 INFO、关节表、DEBUG。
   * u32 的毫秒数 49 天绕回 0 也会当成重启：只是多读一遍
   */
  private takeStatus(status: DuckStatus): void {
    if (this.restartSent || (this.lastNowMs !== null && status.now_ms < this.lastNowMs)) {
      this.restartSent = false;
      this.rereadPending = true;
      this.listener.rebooted?.();
    }
    this.lastNowMs = status.now_ms;
    this.listener.status(status);
    if (this.rereadPending) {
      this.rereading ??= this.rereadBoard().finally(() => {
        this.rereading = null;
      });
    }
    // 走路模型换了、清了（上传时这个位置先是"没有"，装好了是"就绪"或"自检失败"，哪个连接传的都一样）：
    // DEBUG 里它的指纹、自检误差跟着变，概览页上那两行要重读
    const walk = status.model_status[0] ?? null;
    if (this.lastWalkModel !== null && walk !== this.lastWalkModel) {
      this.debugStale = true;
    }
    this.lastWalkModel = walk;
    if (this.debugStale && this.debugReading === null) {
      this.debugStale = false;
      this.debugReading = this.rereadDebug().finally(() => {
        this.debugReading = null;
      });
    }
  }

  /** 走路模型变了以后重读 DEBUG；没读到（超时）下一份 STATUS 再试，断了 closed 会报 */
  private async rereadDebug(): Promise<void> {
    try {
      const debug = await this.readDebug();
      if (debug === null) {
        this.debugStale = true;
      } else {
        this.listener.debug(debug);
      }
    } catch {
      // 只有连接断了会到这里
    }
  }

  /** 板子重启以后重读 INFO、关节表、DEBUG。INFO 没读到（超时、连接断了）就留着，下一份 STATUS 再试 */
  private async rereadBoard(): Promise<void> {
    let info: DuckInfo;
    try {
      info = decodeInfo(await this.client.request(Op.INFO));
    } catch {
      return;
    }
    try {
      const calibration = await this.readCalibration();
      const debug = await this.readDebug();
      this.rereadPending = false;
      this.listener.info(info);
      this.listener.calibration(calibration);
      this.listener.debug(debug);
    } catch {
      // 只有连接断了会到这里（关节表、DEBUG 读不到是 null）：closed 会报
    }
  }

  /** DEBUG（480 字节，蓝牙上约 0.1 秒）：连上、板子重启、走路模型变了时读；读不到不算连接失败 */
  private async readDebug(): Promise<DuckDebug | null> {
    try {
      return decodeDebug(await this.client.request(Op.DEBUG));
    } catch (error) {
      if (error instanceof ClosedError) {
        throw error;
      }
      return null;
    }
  }

  private async readStatus(): Promise<DuckStatus> {
    return decodeStatus(await this.client.request(Op.STATUS));
  }

  private async readCalibration(): Promise<Calibration | null> {
    try {
      return decodeJointTable(await this.client.request(Op.CALIBRATE, JOINT_TABLE_REQUEST));
    } catch (error) {
      if (error instanceof ClosedError) {
        throw error;
      }
      return null;
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const started = performance.now();
      if (!this.paused) {
        const round = this.pollOnce(started);
        this.round = round;
        if (!(await round)) {
          return;
        }
      }
      await sleep(Math.max(0, this.timing.statusEveryMs - (performance.now() - started)));
    }
  }

  /** 读一轮：状态，有人要时加上遥控。连接断了返回 false */
  private async pollOnce(started: number): Promise<boolean> {
    try {
      this.takeStatus(await this.readStatus());
      if (this.failures) {
        this.failures = 0;
        this.listener.health(0);
      }
      if ((this.interests.get('rc') ?? 0) > 0 && started - this.lastRcAt >= this.timing.rcEveryMs) {
        this.lastRcAt = started;
        this.listener.rc(decodeRc(await this.client.request(Op.RC)));
      }
    } catch (error) {
      if (error instanceof ClosedError || !this.running) {
        return false;
      }
      this.failures += 1;
      this.listener.health(this.failures);
    }
    return true;
  }
}
