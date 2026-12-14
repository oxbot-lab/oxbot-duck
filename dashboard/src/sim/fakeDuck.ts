// 演示和测试用的模拟板子：在协议这一层扮演 duck-onboard 的 walk-all 固件（int8-g32，144 MHz，带音频板）。
//
// - 两种端点能用的命令一样，不同的只有回复的节奏和停止原因；
// - 假装蓝牙口时，回复按 120 字节一段、隔十几毫秒分几次到达，和实测一样，用来检验拼帧；
// - 收到 KEEPALIVE，或者让舵机用力的 EXCHANGE（配置器永远不该发，protocol/servoBus.ts）时记下来，测试检查这个数一直是 0；
// - 自己只回答连接本身要的命令：INFO、STATUS、DEBUG、RC、关节表（CALIBRATE 的"读正在用的"，标定模块没装时）、DISARM、BOOTLOADER；
// - 别的命令（标定、读舵机、声音、模型、开关、对频、舵机总线……）交给功能模块的处理器（各模块的 sim.ts，见 sim/handler.ts），
//   没有处理器的命令回 NO_COMMAND / NO_NUMBER（失败都是"类别 + 原因"）；处理器能读关节读数、让遥控链路断一会儿，也能往 STATUS 里填自己的字段；
// - INFO 的命令表照这块模拟板子真的会回答的命令填（自己回答的，加上有处理器的），和固件一样：表里没有的才回 NO_COMMAND；
// - 处理器每条请求先走一步（tick），也能换走路状态机的状态（网页当遥控器，modules/drive/sim.ts）；
// - BOOTLOADER 回 OK 以后 0.1 秒"断开 USB"，交给 onRestartIntoDfu 去扮演 ROM 引导程序（sim/fakeDfuLoader.ts）；
//   假装蓝牙口时蓝牙不断，板子进了 ROM 的串口引导程序、透传不再回答，等芯片经 SimChipIo.mcu 把它刷好、重启
//   （开机时间从 0 算；刷进的固件带 build-info 时，INFO 报它的版本和提交）；reboot() 让主控自己重启一次；
// - 假装蓝牙口时还有板上蓝牙芯片自己的命令通道（chip，ABF3/ABF4），由模块给的 SimChip 回答。
//
// 打开 /?demo 用 USB 的样子演示，/?demo=ble 用蓝牙的样子，再加 &walk 让机器鸭在走路。

import { DEFAULT_CAMERA_ROTATION, DEFAULT_TOF_ROTATION, normalizeRotation, type RotationDeg } from '../protocol/companionRotation';
import { NEVER_SENT, Op, Reply, replyOpcode, Why } from '../protocol/commands';
import { DEBUG_VERSION } from '../protocol/debug';
import { encodeFrame, FrameDecoder } from '../protocol/frame';
import type { DuckInfo } from '../protocol/info';
import { INFO_VERSION } from '../protocol/info';
import { isForbiddenExchange } from '../protocol/servoBus';
import { BusUser, DuckState, MODEL_SLOTS, STATUS_VERSION, WALK_SLOT } from '../protocol/status';
import type { ChipChannel, CompanionChannel, Port, Transport, TransportEvents } from '../transport/transport';
import type { SimJointCalibration } from './encode';
import { encodeDebug, encodeInfo, encodeJointTable, encodeRc, encodeStatus } from './encode';
import type { SimChip, SimContext, SimHandler, SimReply } from './handler';
import { refuse } from './handler';

// 演示用关节标定值，按舵机总线顺序排列。
// 标定模块的模拟板子把它当作"固件里编的默认标定"
export const DEMO_CALIBRATION: readonly SimJointCalibration[] = [
  [10, -1, 2245, 1544, 2607], [11, -1, 1729, 1459, 1999], [12, -1, 2204, 2029, 4095], [13, -1, 2005, 1478, 3259],
  [14, -1, 2378, 1817, 2971], [20, -1, 2423, 1996, 3265], [21, -1, 1969, 1697, 2233], [22, -1, 2234, 0, 2977],
  [23, -1, 1859, 592, 2699], [24, -1, 1826, 1137, 2727], [30, -1, 2261, 1692, 4036], [31, -1, 2053, 932, 2854],
  [32, -1, 3033, 1741, 4077], [33, -1, 2106, 1947, 2149], [34, -1, 1100, 648, 1140],
].map(([id, sign, zero, lo, hi]) => ({ id: id!, sign: sign!, zero: zero!, lo: lo!, hi: hi! }));

/** 站姿，度，总线顺序（duck-onboard src/joints.c default_deg） */
const HOME_DEG = [0, -5, -23, 0, 23, 0, 5, 23, 0, -23, 20, 20, 0, 0, 0];
const CPU_MHZ = 144;
/** 模拟板子自己回答的命令，和它们在 INFO 命令表里的版本（duck-onboard include/bridge.h 的 BRIDGE_*_VERSION） */
const OWN_COMMANDS: Readonly<Record<number, number>> = {
  [Op.INFO]: INFO_VERSION, [Op.DISARM]: 1, [Op.CALIBRATE]: 1, [Op.RC]: 1, [Op.STATUS]: STATUS_VERSION, [Op.BOOTLOADER]: 1,
  [Op.DEBUG]: DEBUG_VERSION,
};
/** 演示板子这次开机的复位标志：复位脚加上电（插上 USB） */
const DEMO_RESET_FLAGS = 0x0c;
/** 演示板子的身份：序列号和 USB 上看到的一样是 24 位十六进制 */
export const DEMO_INFO = { firmware: '0.1.0-dev', commit: 'bb0d6f16', dirty: false, serial: '00112233445566778899AABB', board: 'flow-aio45' } as const;
type FirmwareIdentity = Pick<DuckInfo, 'firmware' | 'commit' | 'dirty'>;

const BUILD_INFO_HEAD = new TextEncoder().encode('Oxbot Duck build-info 1\n');

/**
 * 固件文件里编进去的 build-info 文字（第一行 `Oxbot Duck build-info 1`）（BUILD_INFO 读的就是它，INFO 报的版本、提交也是它）：
 * version=、commit=、dirty= 几行，到 0 结束。没有这段文字（演示固件）是 null
 */
export function buildIdentity(image: Uint8Array): FirmwareIdentity | null {
  let at = -1;
  for (let i = image.indexOf(BUILD_INFO_HEAD[0]!); i >= 0; i = image.indexOf(BUILD_INFO_HEAD[0]!, i + 1)) {
    if (BUILD_INFO_HEAD.every((b, k) => image[i + k] === b)) {
      at = i;
      break;
    }
  }
  if (at < 0) {
    return null;
  }
  const end = image.indexOf(0, at);
  const text = new TextDecoder().decode(image.subarray(at, end < 0 ? image.length : end));
  const field = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1] ?? null;
  const version = field('version');
  const commit = field('commit');
  if (!version || !commit || !/^[0-9a-f]{8,40}$/.test(commit)) {
    return null;
  }
  return { firmware: version, commit: commit.slice(0, 8), dirty: field('dirty') === 'yes' };
}

/** 演示板子的走路模型（DEBUG 里的）：自检误差、走路模型的指纹、权重格式 int8 每 32 个一个系数 */
export const DEMO_DEBUG = { selftest_error: 2.4e-7, model_sha: 'a616a11a', weights: 2 } as const;
const BLE_NOTIFY_BYTES = 120;

export interface FakeDuckOptions {
  port: Port;
  walking?: boolean;
  /** instant：下一个微任务就回复（单元测试）；realistic：按端点模拟延迟和分包 */
  latency?: 'instant' | 'realistic';
  /** 毫秒时钟，测试里换成可以手动拨的 */
  clock?: () => number;
  /** 功能模块提供的命令处理（各模块 sim.ts 的 createSim）；同一个处理器可以给换固件以后的新板子接着用 */
  handlers?: readonly SimHandler[];
  /** 收到 BOOTLOADER、断开 USB 以后：板子在 ROM DFU 里了 */
  onRestartIntoDfu?: () => void;
  /** 假装蓝牙口时，板上蓝牙芯片自己的命令（ABF3/ABF4）怎么回答（modules/firmware/sim.ts） */
  chip?: SimChip;
  /** 是否模拟挂载 RK3566 感知扩展通道（port === 'lan' 时默认开启） */
  withCompanion?: boolean;
}

export class FakeDuck implements Transport {
  readonly simulated = true;
  readonly port: Port;
  readonly name: string;
  /** 收到的、配置器永远不该发的请求（KEEPALIVE、让舵机用力的 EXCHANGE）的次数 */
  forbiddenSeen = 0;
  /** 每种命令收到了几次 */
  readonly received = new Map<number, number>();

  private readonly decoder = new FrameDecoder();
  private readonly latency: 'instant' | 'realistic';
  private events: TransportEvents | null = null;
  private readonly clock: () => number;
  private bootAt: number;
  private state: number;
  private switchOn: boolean;
  private lastStop = 0;
  private stoppedAt = 0;
  private steps = 0;
  private open = false;
  /** 蓝牙口发了 BOOTLOADER：在 ROM 的串口引导程序里，透传的请求都不回答 */
  private rom = false;
  /** 最近一次经蓝牙芯片刷进来的固件（测试看） */
  flashed: Uint8Array | null = null;
  /** INFO 报的版本和提交：一开始是演示板子的，刷进带 build-info 的固件以后是那份固件的 */
  private identity: FirmwareIdentity = { firmware: DEMO_INFO.firmware, commit: DEMO_INFO.commit, dirty: DEMO_INFO.dirty };
  private readonly handlers: ReadonlyMap<number, SimHandler>;
  /** 遥控链路断开（对频）：从哪一刻起断了、到哪一刻恢复（毫秒，板子的时钟） */
  private rcGap: { from: number; until: number } | null = null;
  private readonly onRestartIntoDfu: () => void;
  /** 蓝牙芯片自己的命令通道（只在假装蓝牙口、给了 SimChip 时有） */
  readonly chip?: ChipChannel;
  readonly companion?: CompanionChannel | null;
  private chipEvents: TransportEvents | null = null;

  constructor(options: FakeDuckOptions) {
    this.port = options.port;
    this.name =
      options.port === 'ble'
        ? 'Oxbot Duck 演示（蓝牙）'
        : options.port === 'lan'
          ? 'Oxbot Duck 演示（局域网）'
          : 'Oxbot Duck 演示（USB）';
    this.latency = options.latency ?? 'realistic';
    this.clock = options.clock ?? (() => performance.now());
    this.bootAt = this.clock();
    this.state = options.walking ? DuckState.WALKING : DuckState.LIMP;
    this.switchOn = !!options.walking;
    this.handlers = new Map((options.handlers ?? []).map((h) => [h.opcode, h]));
    this.onRestartIntoDfu = options.onRestartIntoDfu ?? (() => {});
    if (options.port === 'ble' && options.chip) {
      this.chip = this.chipChannel(options.chip);
    }
    if (options.port === 'lan' || options.withCompanion) {
      this.companion = this.createSimCompanion(options.port === 'ble' ? 'ble' : 'lan');
    }
  }

  /** 演示里模拟拨 CH5：开就站起来走，关就松力 */
  setSwitch(on: boolean): void {
    this.switchOn = on;
    this.state = on ? DuckState.WALKING : DuckState.LIMP;
  }

  private get limp(): boolean {
    return this.state === DuckState.LIMP || this.state === DuckState.STOPPED || this.state === DuckState.BOOT;
  }

  async start(events: TransportEvents): Promise<void> {
    this.events = events;
    this.open = true;
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.open) {
      throw new Error('demo duck is closed');
    }
    for (const frame of this.decoder.feed(bytes)) {
      this.received.set(frame.opcode, (this.received.get(frame.opcode) ?? 0) + 1);
      if (this.rom) {
        continue; // ROM 的引导程序不认这种帧
      }
      const [status, data, workMs = 0] = this.answer(frame.opcode, frame.payload);
      const payload = new Uint8Array(1 + data.length);
      payload[0] = status;
      payload.set(data, 1);
      this.deliver(encodeFrame(replyOpcode(frame.opcode), frame.seq, payload), workMs);
      if (frame.opcode === Op.BOOTLOADER && status === Reply.OK) {
        if (this.port === 'ble') {
          this.rom = true;
        } else {
          this.restartIntoDfu();
        }
      }
    }
  }

  async close(): Promise<void> {
    this.unplug();
  }

  /** 模拟拔线或者蓝牙断开 */
  unplug(error?: unknown): void {
    if (!this.open) {
      return;
    }
    this.open = false;
    this.chipEvents?.closed(error);
    this.events?.closed(error);
  }

  private createSimCompanion(kind: 'lan' | 'ble'): CompanionChannel {
    let cameraRotation: RotationDeg = DEFAULT_CAMERA_ROTATION;
    let tofEnabled = true;
    let tofResolution = 4;
    let tofHz = 15;
    let tofRotation: RotationDeg = DEFAULT_TOF_ROTATION;
    let audioVolume = 24;
    let audioMuted = false;
    let cueFollower = true;
    let lastRec: {
      duration_s: number;
      rms_dbfs: number;
      peak_dbfs: number;
      size_bytes: number;
      recorded_at: number;
    } | null = null;
    let ssid = 'Oxbot-Lab-5G';

    const buildTofStatus = () => {
      const t = this.seconds;
      const side = tofResolution;
      const zones = side * side;
      const distances = Array.from({ length: zones }, (_, idx) => {
        const r = Math.floor(idx / side);
        const c = idx % side;
        const center = Math.hypot(r - (side - 1) / 2, c - (side - 1) / 2);
        // As on the gateway, output cells contain readings from the rotated sensor grid.
        let source = idx;
        if (tofRotation === 90) source = (side - 1 - c) * side + r;
        else if (tofRotation === 180) source = zones - 1 - idx;
        else if (tofRotation === 270) source = c * side + side - 1 - r;
        return Math.round(340 + center * 150 + 35 * Math.sin(t * 1.4 + source * 0.3));
      });
      const nearest = Math.min(...distances);
      return {
        bus: 3,
        alive: true,
        detail: `VL53L5CX ranging ${side}x${side} @ ${tofHz} Hz on i2c-3`,
        ranging: tofEnabled,
        resolution: side,
        hz: tofHz,
        rotation: tofRotation,
        error: null,
        frame: tofEnabled
          ? {
              resolution: side,
              rotation: tofRotation,
              distances_mm: distances,
              statuses: Array.from({ length: zones }, () => 5),
              nearest_mm: nearest,
              min_any_mm: nearest,
              obstacle_ahead: nearest <= 220,
              age_ms: 18.0,
            }
          : null,
      };
    };

    const buildAudioStatus = () => ({
      available: true,
      card: 'aic3104',
      sounds_dir: '/opt/oxbot-duck/sounds',
      track_count: 95,
      volume: audioVolume,
      muted: audioMuted,
      cue_follower: cueFollower,
      recording_busy: false,
      last_recording: lastRec,
    });

    return {
      kind,
      httpBase: null,
      call: async <T = unknown>(op: string, params: Record<string, unknown> = {}): Promise<T> => {
        const t = this.seconds;
        switch (op) {
          case 'health':
            return {
              system: {
                companion: 'rk3566',
                hostname: 'oxbot-duck-demo',
                kernel: '6.1.75',
                arch: 'aarch64',
                temp_c: Number((49.5 + 1.2 * Math.sin(t * 0.4)).toFixed(1)),
                cpu_mhz: 1800,
                npu_mhz: 900,
                uptime_s: Math.round(t + 640),
                ips: ['192.168.1.94'],
                wifi_available: true,
                wifi_ssid: ssid,
                wifi_signal: 84,
                http_port: 8080,
                ble_active: true,
                ble_name: 'Oxbot Duck RK3566',
              },
              uart: {
                port: '/dev/ttyS4',
                baud: 1500000,
                node_exists: true,
                connected: true,
                rtt_ms: 2.08,
                requests_ok: 420 + this.steps,
                requests_err: 0,
              },
              camera: {
                bound: true,
                device: '/dev/video0',
                available: true,
                streaming: false,
                rotation: cameraRotation,
              },
              tof: buildTofStatus(),
              audio: buildAudioStatus(),
              i2c: { pin3_5_bus: 3, fusb302_bound: false },
            } as T;
          case 'tof_config':
            if (typeof params.enabled === 'boolean') tofEnabled = params.enabled;
            if (params.resolution === 4 || params.resolution === 8) tofResolution = params.resolution;
            if (typeof params.hz === 'number') tofHz = params.hz;
            if (typeof params.rotation === 'number') tofRotation = normalizeRotation(params.rotation, DEFAULT_TOF_ROTATION);
            return buildTofStatus() as T;
          case 'camera_config':
            if (typeof params.rotation === 'number') {
              cameraRotation = normalizeRotation(params.rotation);
            }
            return {
              bound: true,
              device: '/dev/video0',
              available: true,
              streaming: false,
              rotation: cameraRotation,
            } as T;
          case 'tof_frame':
            return buildTofStatus() as T;
          case 'audio_config':
            if (typeof params.volume === 'number') {
              audioVolume = Math.max(0, Math.min(30, Math.round(params.volume)));
            }
            if (typeof params.muted === 'boolean') {
              audioMuted = params.muted;
            }
            if (typeof params.cue_follower === 'boolean') {
              cueFollower = params.cue_follower;
            }
            return buildAudioStatus() as T;
          case 'audio_play':
            if (params.stop) {
              return { stopped: true } as T;
            }
            return { played: true, track: typeof params.track === 'number' ? params.track : 9 } as T;
          case 'audio_record':
            lastRec = {
              duration_s: typeof params.seconds === 'number' ? params.seconds : 4.0,
              rms_dbfs: -18.4,
              peak_dbfs: -3.2,
              size_bytes: 128044,
              recorded_at: Math.floor(Date.now() / 1000),
            };
            return lastRec as T;
          case 'audio_replay':
            return { replayed: true } as T;
          case 'camera_snapshot':
            return { bytes: 0, jpeg_b64: '' } as T;
          case 'wifi_status':
            return { ssid, signal: 84, ips: ['192.168.1.94'], hostname: 'oxbot-duck-demo' } as T;
          case 'wifi_scan':
            return {
              networks: [
                { ssid, signal: 84, security: 'WPA2', active: true },
                { ssid: 'Oxbot-Field-2.4G', signal: 67, security: 'WPA2', active: false },
              ],
            } as T;
          case 'wifi_connect':
            if (!this.limp) {
              throw new Error('正在上力：请先松力再切换 Wi-Fi');
            }
            if (typeof params.ssid === 'string' && params.ssid.trim()) {
              ssid = params.ssid.trim();
            }
            return { ssid, signal: 86, ips: ['192.168.1.94'], hostname: 'oxbot-duck-demo' } as T;
          default:
            throw new Error(`unknown companion op: ${op}`);
        }
      },
    };
  }

  /** ABF3 写进来的字节交给模块的 SimChip；它的回答像透传的回复一样，按蓝牙的延迟和分包从 ABF4 回去 */
  private chipChannel(sim: SimChip): ChipChannel {
    let receive: ((bytes: Uint8Array) => void) | null = null;
    return {
      open: async (events) => {
        this.chipEvents = events;
        receive ??= sim.connect({
          notify: (bytes, workMs) => this.deliver(bytes, workMs, (chunk) => this.chipEvents?.data(chunk)),
          mcu: { inRom: () => this.rom, boot: (image) => this.bootFlashed(image) },
        });
      },
      write: async (bytes) => {
        if (!this.open) {
          throw new Error('demo duck is closed');
        }
        receive?.(bytes);
      },
    };
  }

  /** 蓝牙芯片刷好了飞控：从新固件启动 */
  private bootFlashed(image: Uint8Array): void {
    this.rom = false;
    this.flashed = image;
    this.identity = buildIdentity(image) ?? this.identity;
    this.reboot();
  }

  /**
   * 主控重启（掉电、看门狗、刷完固件）：开机时间从 0 算，松力待命。假装蓝牙口时连接不断（板上蓝牙芯片一直连着）；
   * 假装 USB 时 USB 断开，和真板一样
   */
  reboot(): void {
    if (this.port === 'usb') {
      this.unplug(new DOMException('The device has been lost.', 'NetworkError'));
      return;
    }
    this.bootAt = this.clock();
    this.state = DuckState.LIMP; // 真板是先"刚开机"，遥控器的 CH5 关着或者网页发站起关，马上就是待命
    this.switchOn = false;
    this.lastStop = 0;
  }

  private get seconds(): number {
    return (this.clock() - this.bootAt) / 1000;
  }

  /** 板子回 OK 以后等 0.1 秒、断开 USB，然后重启进 ROM DFU */
  private restartIntoDfu(): void {
    const go = () => {
      this.unplug(new DOMException('The device has been lost.', 'NetworkError'));
      this.onRestartIntoDfu();
    };
    if (this.latency === 'instant') {
      queueMicrotask(go);
    } else {
      setTimeout(go, 100);
    }
  }

  /** 返回 [状态码, 回复数据, 板子处理要多久（毫秒，只在 realistic 时等）]；失败时数据是原因那一个字节 */
  private answer(opcode: number, payload: Uint8Array): SimReply {
    const none = new Uint8Array();
    if ((NEVER_SENT as readonly number[]).includes(opcode)) {
      this.forbiddenSeen += 1;
      return refuse(Why.ABSENT);
    }
    if (opcode === Op.EXCHANGE && isForbiddenExchange(payload)) {
      this.forbiddenSeen += 1;
    }
    this.advance();
    for (const h of new Set(this.handlers.values())) {
      h.tick?.(this.context(this.limp));
    }
    const limp = this.limp;
    const handler = this.handlers.get(opcode);
    if (handler) {
      return handler.handle(payload, this.context(limp));
    }
    switch (opcode) {
      case Op.INFO:
        return payload.length ? refuse(Why.MALFORMED) : [Reply.OK, this.info()];
      case Op.STATUS:
        return [Reply.OK, this.status()];
      case Op.DEBUG:
        return [Reply.OK, this.debug()];
      case Op.RC:
        return [Reply.OK, this.rc()];
      case Op.CALIBRATE:
        // 标定模块没装时只回答连接要的那一种：读正在用的关节表
        return payload.length === 2 && payload[0] === 0 && payload[1] === 0
          ? [Reply.OK, encodeJointTable(20261113, DEMO_CALIBRATION)]
          : refuse(Why.MALFORMED);
      case Op.DISARM:
        if (this.state !== DuckState.LIMP && this.state !== DuckState.STOPPED) {
          this.state = DuckState.STOPPED;
          this.lastStop = 8; // 上位机发来松力，哪个口都一样
          this.stoppedAt = this.seconds;
        }
        for (const h of new Set(this.handlers.values())) {
          h.disarmed?.();
        }
        return [Reply.OK, none];
      case Op.BOOTLOADER:
        if (!limp) {
          return refuse(Why.WALKING); // 固件先看走路状态机是不是占着总线，再看请求
        }
        if (payload.length !== 4) {
          return refuse(Why.MALFORMED);
        }
        return new TextDecoder().decode(payload) === 'DFU!' ? [Reply.OK, none] : refuse(Why.VALUE);
      default:
        // 表里没有的命令；SOUND、RX_BIND 没有处理器时，固件说的是"没接语音板""没有接收机"
        return refuse(opcode === Op.SOUND ? Why.ABSENT : opcode === Op.RX_BIND ? Why.ABSENT : Why.ABSENT);
    }
  }

  private context(limp: boolean): SimContext {
    return {
      limp,
      now: this.clock(),
      port: this.port,
      positions: () => this.positions(),
      interruptRc: (ms) => {
        this.rcGap = { from: this.clock(), until: this.clock() + ms };
      },
      state: () => this.state,
      lastStop: () => this.lastStop,
      setState: (state, lastStop) => {
        this.state = state;
        if (lastStop !== undefined) {
          this.lastStop = lastStop;
          this.stoppedAt = this.seconds;
        }
      },
      status: () => this.status(),
      slotAction: (slot) => {
        for (const h of new Set(this.handlers.values())) {
          const action = h.slotAction?.(slot);
          if (action !== undefined) {
            return action;
          }
        }
        return null;
      },
    };
  }

  /** 松力以后过 6 秒，假装用户把 CH5 拨到了关 */
  private advance(): void {
    this.steps += 1;
    if (this.state === DuckState.STOPPED && this.seconds - this.stoppedAt > 6) {
      this.state = DuckState.LIMP;
      this.switchOn = false;
    }
  }

  private poseDeg(): number[] {
    const t = this.seconds;
    if (!this.limp) {
      const phase = t * 2 * Math.PI * 1.6;
      return HOME_DEG.map((deg, j) => {
        const leg = j < 5 ? 1 : j < 10 ? -1 : 0;
        const swing = j % 5 === 2 ? 9 : j % 5 === 3 ? 12 : j % 5 === 4 ? 6 : 0;
        return deg + leg * swing * Math.sin(phase + (j % 5) * 0.4) + (j === 12 ? 6 * Math.sin(t * 0.7) : 0);
      });
    }
    // 松力：腿稍微塌下来，读数有一两个计数的抖动
    return HOME_DEG.map((deg, j) => deg * 0.7 + (j === 12 ? 4 : 0) + 0.05 * Math.sin(t * 3 + j));
  }

  private positions(): number[] {
    return this.poseDeg().map((deg, j) => {
      const c = DEMO_CALIBRATION[j]!;
      return Math.round(c.zero + (c.sign * deg * 4095) / 360);
    });
  }

  /** INFO：命令表是这块模拟板子真的会回答的命令 */
  private info(): Uint8Array {
    const commands: Record<number, number> = { ...OWN_COMMANDS };
    for (const [opcode, handler] of this.handlers) {
      commands[opcode] = handler.version ?? 1;
    }
    return encodeInfo({ ...DEMO_INFO, ...this.identity, reset_flags: DEMO_RESET_FLAGS, commands });
  }

  /** STATUS 和 DEBUG 共用的那些：状态、姿态、关节 */
  private live() {
    const t = this.seconds;
    const walking = this.state === DuckState.WALKING;
    const wobble = walking ? 0.06 : 0.01;
    const gx = wobble * Math.sin(t * 2.1);
    const gy = wobble * Math.sin(t * 1.3 + 1);
    return {
      t,
      walking,
      state: this.state,
      last_stop: this.lastStop,
      ready: true,
      rc_valid: true,
      switch_on: this.switchOn,
      imu_valid: true,
      stored_calibration: false,
      calibration_problem: false,
      now_ms: Math.round(t * 1000),
      lost_replies: 0,
      write_errors: 0,
      rc_age_ms: this.rcGapMs + 4 + Math.round(8 * Math.random()),
      cmd: walking ? [0.25, 0, 0.1 * Math.sin(t * 0.5)] : [0, 0, 0],
      mouth_deg: 0,
      grav: [gx, gy, -Math.sqrt(1 - gx * gx - gy * gy)],
      gyro_rad: [0.02 * Math.cos(t * 2.1), 0.01 * Math.cos(t * 1.3), 0],
      position: this.positions(),
    };
  }

  private status(): Uint8Array {
    const { t: _t, walking: _walking, ...live } = this.live();
    const fromModules = Object.assign({}, ...[...new Set(this.handlers.values())].map((h) => h.status?.() ?? {}));
    return encodeStatus({
      ...live,
      // 谁在用舵机：模拟板子自己只知道遥控器（演示里拨 CH5）；网页当遥控器、舵机设置拿着租约时由那个模块的处理器填
      bus_user: this.limp ? BusUser.FREE : BusUser.REMOTE,
      action_slot: 0,
      // 走路模型在片外 Flash 的位置 0：模型模块的模拟板子没装时，当它是就绪的、别的位置空着
      model_status: Array.from({ length: MODEL_SLOTS }, (_, slot) => (slot === WALK_SLOT ? 1 : 0)),
      battery_mv: 7400,
      ...fromModules,
    });
  }

  /** DEBUG：一个周期的完整快照，加开机时定下来的自检结果、模型指纹、主频 */
  private debug(): Uint8Array {
    const { t, walking, ...live } = this.live();
    const policyCycles = walking ? Math.round((6.3 + 0.1 * Math.sin(t)) * CPU_MHZ * 1000) : 0;
    const gx = live.grav[0]!;
    const gy = live.grav[1]!;
    return encodeDebug({
      ...live,
      steps: Math.round(t * 50),
      policy_steps: walking ? Math.round(t * 50) : 0,
      policy_cycles: policyCycles,
      policy_cycles_max: Math.round(6.42 * CPU_MHZ * 1000),
      selftest_error: DEMO_DEBUG.selftest_error,
      selftest_cycles: Math.round(6.39 * CPU_MHZ * 1000),
      model_sha: DEMO_DEBUG.model_sha,
      imu_sha: 'ba6f3d5c',
      joint_calibration_date: 20261113,
      eopb0: 0x00fc,
      cpu_mhz: CPU_MHZ,
      speed: live.position.map(() => (walking ? Math.round(40 * Math.sin(t * 9)) : 0)),
      accel_raw: [Math.round(gx * 2048), Math.round(gy * 2048), -2048],
      gyro_raw: [3, -2, 1],
      goals: live.position.map((p) => Math.max(0, p)),
      weights: DEMO_DEBUG.weights,
      eopb0_result: 0,
      obs: new Array<number>(55).fill(0),
      action: new Array<number>(14).fill(0),
    });
  }

  /** 遥控链路断开期间（对频）收不到遥控器：数据的年龄一直变大 */
  private get rcGapMs(): number {
    const now = this.clock();
    if (this.rcGap && now >= this.rcGap.until) {
      this.rcGap = null;
    }
    return this.rcGap ? Math.round(now - this.rcGap.from) : 0;
  }

  private rc(): Uint8Array {
    const t = this.seconds;
    const gap = this.rcGapMs;
    const stick = (k: number) => Math.round(992 + (this.state === DuckState.WALKING ? 400 * Math.sin(t * 0.8 + k) : 0));
    const off = 191;
    const on = 1792;
    return encodeRc({
      channels: [stick(0), stick(1), 992, stick(3), this.switchOn ? on : off, off, off, off, 992, off, off, off, off, off, off, off],
      channelsAgeMs: 6 + gap,
      // 上行 RSSI 两根天线 48、52 dBm（取负）、LQ 100、SNR 9，下行 RSSI 61、下行 LQ 100
      link: [48, 52, 100, 9, 0, 0, 0, 61, 100, 0],
      linkAgeMs: 90 + gap,
      frames: Math.round((t - gap / 1000) * 150),
    });
  }

  private deliver(frame: Uint8Array, workMs = 0, sink: (chunk: Uint8Array) => void = (chunk) => this.events?.data(chunk)): void {
    const emit = (chunk: Uint8Array) => {
      if (this.open) {
        sink(chunk);
      }
    };
    if (this.latency === 'instant') {
      queueMicrotask(() => emit(frame));
      return;
    }
    if (this.port === 'usb' || this.port === 'lan') {
      setTimeout(() => emit(frame), 3 + workMs);
      return;
    }
    // 蓝牙：115200 波特每字节 87 µs 送到蓝牙芯片，再按 120 字节一段通知手机
    const uartMs = frame.length * 0.087;
    for (let o = 0, k = 0; o < frame.length; o += BLE_NOTIFY_BYTES, k++) {
      const chunk = frame.slice(o, o + BLE_NOTIFY_BYTES);
      setTimeout(() => emit(chunk), 30 + workMs + Math.min(uartMs, (o + chunk.length) * 0.087) + 15 * k);
    }
  }
}
