// 模块看到的"这次连接"：发命令、松力，和几样只读的信息。
// 会话（session/）、链路（link/）的对象本身不交给模块，模块也不能直接引用这两层（test/architecture.test.ts 检查）：
// 会话对象按这个接口交出去，结构相同，类型上只露出这些。模块要的新东西加在这里，不要让模块伸手进会话。

import type { LinkStats } from '../link/bridgeClient';
import type { Opcode } from '../protocol/commands';
import type { DuckStatus } from '../protocol/status';
import type { Interest, PortTiming, RequestOptions } from '../session/session';
import type { ChipChannel, CompanionChannel, Port } from '../transport/transport';

export type { ChipChannel, CompanionChannel, Interest, LinkStats, PortTiming, RequestOptions };

/** 板子说片外 Flash 在忙（NOT_NOW / FLASH_BUSY）时等一会儿再试（link/retry.ts）。链路层不自动重发，要不要重试由模块决定 */
export { retryWhileBusy } from '../link/retry';

export interface DuckConnection {
  /** 连的是 USB 还是蓝牙 */
  readonly port: Port;
  /** 这种连法的节奏（session/session.ts 的 PORT_TIMING）：模块按它定轮询快慢，不自己按 usb / ble 分 */
  readonly timing: PortTiming;
  /** 发一条模块自己的命令，返回回复里状态码后面的数据；不是 OK 时抛 ReplyError（带着哪一类、原因） */
  request(opcode: Opcode, payload?: Uint8Array, options?: RequestOptions): Promise<Uint8Array>;
  /** 松力，排到队首 */
  stop(): Promise<Uint8Array>;
  /** 页面显示时登记要哪份数据（比如遥控通道），返回注销的函数 */
  want(interest: Interest): () => void;
  /** 暂停会话自己读状态、遥控，等正在读的读完才返回；返回恢复的函数。经蓝牙更新固件时用 */
  pausePolling(): Promise<() => void>;
  /** 重新读一次关节标定（保存或恢复出厂以后，正在用的关节表变了） */
  refreshCalibration(): Promise<void>;
  /** 把模块读到的 STATUS 交给全局（控制页：DRIVE 的回复就是一份 STATUS，会话自己的轮询那时暂停着） */
  publishStatus(status: DuckStatus): void;
  /** 一问一答的统计：发了多少、超时多少（概览页显示） */
  readonly stats: LinkStats;
  /** 板上蓝牙芯片自己的通道（ABF3 / ABF4）：只有蓝牙连接有 */
  readonly chip: ChipChannel | null;
  /** RK3566 感知扩展网关通道（局域网 RPC / 蓝牙 ABF5）：直连主控板时为 null */
  readonly companion: CompanionChannel | null;
}
