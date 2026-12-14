// 依赖注入：用 React Context 把"服务"交给页面和模块。模块只经这里拿连接和板子的数据，不直接引用 store/
// （test/architecture.test.ts 检查）。默认就是真的连接仓库；测试或者以后别的宿主可以换一套。
//
// - 页面里用钩子：useSession()、useDuckState(选择器)、useServices()；
// - 不在 React 里的流程（比如更新固件，板子断开期间还要接着跑）由页面把 useServices() 拿到的服务传进去。

import { createContext, useContext } from 'react';
import type { DuckState } from '../store/duck';
import { useDuck } from '../store/duck';
import { autoConnectUsb, connectLan, connectUsb, currentSession, dfuBus, restartIntoDfu } from '../store/connect';
import type { DfuBus } from '../transport/dfu';
import type { DuckConnection } from './connection';

export type { DuckState };
export type { ChipChannel, CompanionChannel, DuckConnection, Interest, LinkStats, PortTiming, RequestOptions } from './connection';
export { retryWhileBusy } from './connection';

export interface DuckServices {
  /** 连接和板子数据的仓库（zustand）：页面用 useDuckState 订阅，流程用 duck.getState() 读 */
  duck: typeof useDuck;
  /** 当前的连接；没连时是 null。只露出 DuckConnection（services/connection.ts），不是会话对象本身 */
  session(): DuckConnection | null;
  /** 弹出 Chrome 的串口选择框，连上选的机器鸭 */
  connectUsb(): Promise<void>;
  /** 以前授权过、现在插着的机器鸭：不弹选择框直接连 */
  autoConnectUsb(): Promise<void>;
  /** 经局域网连上 RK3566 网关 */
  connectLan(host: string): Promise<void>;
  /** 让板子重启进 DFU；之后的断开不算"连接断开了" */
  restartIntoDfu(): Promise<void>;
  /** 现在去哪找 DFU 设备：真板是 WebUSB，演示是模拟的引导程序 */
  dfuBus(): DfuBus;
}

export const defaultServices: DuckServices = {
  duck: useDuck,
  session: currentSession,
  connectUsb,
  autoConnectUsb,
  connectLan,
  restartIntoDfu,
  dfuBus,
};

const ServicesContext = createContext<DuckServices>(defaultServices);

export const ServicesProvider = ServicesContext.Provider;

export const useServices = (): DuckServices => useContext(ServicesContext);

/** 订阅连接和板子数据的一部分：只有选出来的值变了才重画 */
export function useDuckState<T>(selector: (s: DuckState) => T): T {
  return useServices().duck(selector);
}

/**
 * 当前的连接，和这次连接的编号（每连一次加 1，板子重启过、连接没断也加 1）。编号变了，组件会重画，
 * 按编号分开的缓存（TanStack Query 的键里带上它）也就不算数了。
 */
export function useSession(): { session: DuckConnection | null; sessionId: number } {
  const sessionId = useDuckState((s) => s.sessionId);
  const online = useDuckState((s) => s.phase === 'online');
  const { session } = useServices();
  return { session: online ? session() : null, sessionId };
}
