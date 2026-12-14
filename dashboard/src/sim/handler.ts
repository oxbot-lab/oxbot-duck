// 模拟板子的命令处理：功能模块把自己那几个命令怎么回答交给模拟板子（FakeDuck 的 handlers），
// 模拟板子只管公共的部分：INFO、STATUS、RC、关节表（CALIBRATE 的"读正在用的"，标定模块没装时）、松力、重启进 DFU、回复的延迟和分包。

import type { WhyCode } from '../protocol/commands';
import { replyOf } from '../protocol/commands';
import type { Port } from '../transport/transport';
import type { SimStatus } from './encode';

export interface SimContext {
  /** 机器鸭是不是松力（开机、待命、已停止） */
  limp: boolean;
  /** 板子的毫秒时钟 */
  now: number;
  port: Port;
  /** 15 个关节现在的原始读数，总线顺序 */
  positions(): number[];
  /** 遥控链路断开这么久（毫秒）：这段时间 RC 数据的年龄一直变大，然后恢复（对频用） */
  interruptRc(ms: number): void;
  /** 走路状态机现在的状态（STATUS 偏移 1） */
  state(): number;
  /** 上次停止原因（STATUS 偏移 2） */
  lastStop(): number;
  /** 换状态（网页当遥控器：站起、走路、做动作、停下）；给了 lastStop 就记成这次的停止原因 */
  setState(state: number, lastStop?: number): void;
  /** 这一刻的 STATUS（各处理器的 status() 都算上），和收到 STATUS 请求时回的一样：DRIVE 的回复就是它 */
  status(): Uint8Array;
  /** 片外 Flash 一个位置里能用的动作怎么跑（由回答 MODELS 的处理器给）；没有是 null */
  slotAction(slot: number): SimAction | null;
}

/** 一个位置的动作，网页当遥控器的模拟要知道的几样（模型文件头里的参数） */
export interface SimAction {
  /** 手动做的（不是摔倒以后） */
  byHand: boolean;
  /** 开关开着一直做（按住） */
  hold: boolean;
  /** 做多久，毫秒（按住的：松开以后多久站好） */
  ms: number;
}

/** [状态码, 回复数据, 板子处理要多久（毫秒，只在 realistic 时等）]。失败时数据是原因那一个字节（refuse） */
export type SimReply = [status: number, data: Uint8Array, workMs?: number];

/**
 * 失败的回复：哪一类、原因，后面不带内容。
 * partial 只有 EXCHANGE 用：失败前已经收到的舵机字节接在原因后面。
 */
export const refuse = (why: WhyCode, partial: Uint8Array = new Uint8Array()): SimReply => [replyOf(why), Uint8Array.of(why, ...partial)];

export interface SimHandler {
  readonly opcode: number;
  /** 这条命令在 INFO 命令表里的版本（duck-onboard include/bridge.h 的 BRIDGE_*_VERSION）；不写是 1 */
  readonly version?: number;
  handle(payload: Uint8Array, ctx: SimContext): SimReply;
  /** 收到 DISARM 以后（模拟板子自己回答 DISARM，再通知各处理器） */
  disarmed?(): void;
  /** 这个功能在 STATUS 里的那几个字段（比如动作模型的状态）；没有处理器给的字段用默认值 */
  status?(): Partial<SimStatus>;
  /** 每收到一条请求先走一步（按时钟推进自己的状态：比如网页停发 DRIVE 1 秒以后松力） */
  tick?(ctx: SimContext): void;
  /** 回答 MODELS 的处理器：一个位置的动作怎么跑（SimContext.slotAction） */
  slotAction?(slot: number): SimAction | null;
}

/**
 * 模拟板上蓝牙芯片自己的命令通道（ABF3 写、ABF4 通知），由用到它的模块提供（modules/firmware/sim.ts）。整页共用一份。
 */
export interface SimChip {
  /** 一次蓝牙连接：返回"ABF3 收到一段字节"的处理函数 */
  connect(io: SimChipIo): (bytes: Uint8Array) => void;
}

export interface SimChipIo {
  /** 从 ABF4 通知回去，按蓝牙的延迟和分包；workMs：芯片处理要多久（只在 realistic 时等） */
  notify(bytes: Uint8Array, workMs?: number): void;
  /** 芯片 UART1 那头的飞控（经蓝牙刷机器鸭的固件用）；没有就是芯片连不上飞控 */
  mcu?: SimMcu;
}

export interface SimMcu {
  /** 飞控在 ROM 的串口引导程序里（发了 BOOTLOADER 以后），芯片能刷它 */
  inRom(): boolean;
  /** 芯片写完、校验过：飞控从新固件启动 */
  boot(image: Uint8Array): void;
}
