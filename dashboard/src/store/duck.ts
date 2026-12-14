// 连接和板子数据的状态仓库（zustand）：只放状态本身。怎么连、断开、自动重连在 connect.ts，它把数据写进这里。
//
// 会话（DuckSession）在 React 外面跑，通过 SessionListener 把数据推进来；组件用选择器只订阅自己要的字段，
// 所以 STATUS 每 100 ms 来一次时，只有显示它的组件重画。

import { create } from 'zustand';
import { STALE_AFTER_FAILURES } from '../session/session';
import type { Calibration } from '../protocol/calibration';
import type { DuckDebug } from '../protocol/debug';
import type { DuckInfo } from '../protocol/info';
import type { RcSnapshot } from '../protocol/rc';
import type { DuckStatus } from '../protocol/status';
import type { Port } from '../transport/transport';

export type Phase = 'idle' | 'connecting' | 'reconnecting' | 'online';

/**
 * 连接失败或者断开的原因，页面按它找文字（i18n 的 error.*）。
 * notDuck：蓝牙设备没有透传服务；otherFirmware：USB 上第一条请求（INFO）没回答，板上多半不是机器鸭固件（Betaflight 和机器鸭同一个 USB 编号）
 */
export type LinkError = 'notDuck' | 'otherFirmware' | 'portBusy' | 'noReply' | 'bleFailed' | 'lanFailed' | 'lanHttpsBlocked' | 'lost' | 'unknown';

export interface DuckState {
  phase: Phase;
  port: Port | null;
  /** 是否带有 RK3566 感知扩展通道（局域网连接为 'lan'，RK3566 蓝牙为 'ble'，直连主控板为 null） */
  companionKind: 'lan' | 'ble' | null;
  simulated: boolean;
  deviceName: string | null;
  status: DuckStatus | null;
  calibration: Calibration | null;
  /** 连上时、板子重启过以后各读一次的 DEBUG：开机自检、模型指纹、权重格式、主频；没读到、正在重读是 null */
  debug: DuckDebug | null;
  rc: RcSnapshot | null;
  /** 读到的 INFO：什么固件、哪只机器鸭、有哪些命令。连上时读一次，板子重启过以后重读（正在重读时是 null） */
  info: DuckInfo | null;
  /**
   * 每连上一次加 1，板子重启过、连接没断（蓝牙上主控重启）也加 1：模块按它区分"是不是同一次连接上的同一次开机"
   * （换了，缓存的数据、流程的结果就不算数）
   */
  sessionId: number;
  /** 连续读不到状态的次数 */
  failures: number;
  error: LinkError | null;
}

/** 没连接时的样子；每次连接、断开都从它重新开始 */
export const initial: DuckState = {
  phase: 'idle',
  port: null,
  companionKind: null,
  simulated: false,
  deviceName: null,
  status: null,
  calibration: null,
  debug: null,
  rc: null,
  info: null,
  sessionId: 0,
  failures: 0,
  error: null,
};

export const useDuck = create<DuckState>()(() => initial);

export const isStale = (failures: number): boolean => failures >= STALE_AFTER_FAILURES;

export function dismissError(): void {
  useDuck.setState({ error: null });
}
