// 页面什么时候自动跳到别的页，规矩都在这个文件（holdRules），开头一张表；外壳只有 Root 照着跳。
// 占住屏幕：更新固件时板子重启进 DFU、写音频板要一分钟，连接会断开、或者不能半途走开，
// 页面要一直停在那一页。模块在登记信息里声明 hold（modules/types.ts 的 ScreenHold）；这里不点名具体模块（架构测试检查）。
// 页面用哪个外壳由网址定（router.tsx），这里只决定跳不跳、按钮锁不锁。
//
// 状态表（holdRules，test/route.test.ts 逐行核对；"拦住"那一行是 BlockLeaving，test/app/shell.test.tsx 核对）：
//
// | 谁占着               | 连着机器鸭 | 网址                            | 跳去哪                                   | 菜单 | 断开、回连接页 |
// |----------------------|----------|---------------------------------|------------------------------------------|------|----------------|
// | 没人                 | 连着     | 菜单的页                        | 不跳（这种连法用不了的页也不跳，看原因） | 能点 | 能点           |
// | 没人                 | 没连着   | 菜单的页                        | 连接页，记着从哪来（from）               | 锁   | 能点           |
// | 不忙                 | 没连着   | 连接页                          | 不跳                                     | —    | 能点           |
// | 不忙                 | 连着     | 连接页                          | 记着的那一页；没记着、这种连法用不了的去概览 | — | 能点           |
// | 不忙                 | 都行     | 入口进的页                      | 不跳                                     | —    | 能点           |
// | 正在刷（busy）       | 都行     | 开始刷的网址                    | 不跳                                     | 锁   | 锁             |
// | 正在刷（busy）       | 都行     | 要换页（后退、前进……）          | 拦住，网址、页面都不动                   | 锁   | 锁             |
// | 正在刷（busy）       | 都行     | 别的（地址栏里改的）            | 回开始刷的网址                           | 锁   | 锁             |
// | 占着不忙（菜单里的） | 没连着   | 它那一页                        | 不跳                                     | 锁   | 能点           |
// | 占着不忙（菜单里的） | 没连着   | 菜单的别的页                    | 它那一页                                 | 锁   | 能点           |
// | 占着不忙             | 连着     | 任何页                          | 不跳                                     | 能点 | 能点           |
// | 占着不忙（不在菜单） | 没连着   | 菜单的页                        | 连接页（它不在菜单里）                   | 锁   | 能点           |
//
// "占着不忙"：刷完板子没回来。"不忙"：没人占，或者占着不忙。
// 刚连上时停在这种连法用不了的页（规则里写了 usbOnly 的页在蓝牙下，现在没有这样的页），走的是连接页那一行：
// 没连着（包括正在连）时菜单的页只能是占着的那一页；正在连时连法已经定了，那一页画成锁着的卡片、页面卸下、不再占着，
// 于是先回连接页，连上以后按记着的来处走，用不了的去概览。
// "拦住"用 React Router 的 useBlocker（BlockLeaving）：页面不被卸下，页面上的草稿（选的固件文件）还在。地址栏里手改的网址
// 它拦不住，那种才"回开始刷的网址"（holdRules），页面会重新装。
// "从哪来"放在历史记录的附带数据里（React Router 的 state），不写进网址：网址上只有 #/connect，刷新也还记得。
// 放开（ScreenHold.release）：点"回连接页"、点"断开"、到了连接页（ConnectPage）。正在刷时这几样都做不到。

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useBlocker, useLocation } from 'react-router';
import { portBlocker } from '../capabilities/capabilities';
import type { DuckModule } from '../modules/types';
import { useDuck } from '../store/duck';
import type { Port } from '../transport/transport';
import { moduleById, MODULES } from './pages';

/** 正在占住屏幕的模块 */
export interface Holder {
  module: DuckModule;
  /** 正在刷：连着板子也不能切走 */
  busy: boolean;
}

/** 正在占住屏幕的模块，正在刷的优先；没有是 null */
export function screenHolder(): Holder | null {
  let held: Holder | null = null;
  for (const m of MODULES) {
    const h = m.hold?.get();
    if (h?.busy) {
      return { module: m, busy: true };
    }
    if (h && !held) {
      held = { module: m, busy: false };
    }
  }
  return held;
}

/** 任何一个能占住屏幕的模块变了就通知 */
export function subscribeHolders(listener: () => void): () => void {
  const offs = MODULES.flatMap((m) => (m.hold ? [m.hold.subscribe(listener)] : []));
  return () => offs.forEach((off) => off());
}

/** 放开所有占着屏幕的（"回连接页"、"断开"、到了连接页）。正在刷的模块自己不放 */
export function releaseHolders(): void {
  for (const m of MODULES) {
    m.hold?.release();
  }
}

/** 网址是哪种页：连接页、从入口进的页（#/tool/<id>）、菜单的页 */
export const frameOf = (pathname: string): 'connect' | 'tool' | 'menu' =>
  pathname === '/connect' ? 'connect' : pathname.startsWith('/tool/') ? 'tool' : 'menu';

/** 这种连法下这一页整页用不了（规则里写了 usbOnly 的页在蓝牙下） */
const blockedOn = (m: DuckModule, port: Port): boolean => !!m.rule && portBlocker(m.rule, port) !== null;

/**
 * 菜单的页没连着机器鸭时去哪：占着屏幕的是菜单里的页（更新固件时板子在 DFU 里、刷完蓝牙芯片芯片重启）就留在它那一页；
 * 否则去连接页（holdRules 记下从哪来，连上以后回来）。连着时不跳：从菜单点进这种连法用不了的页，照样能看原因
 */
function menuRedirect(pathname: string, connected: Port | null, holder: DuckModule | null): string | null {
  if (connected) {
    return null;
  }
  if (holder?.group) {
    return pathname === `/${holder.id}` ? null : `/${holder.id}`;
  }
  return '/connect';
}

/** 在连接页连上了：回记着的那一页（菜单里的页才算）；没记着、这种连法用不了的去概览 */
function backFromConnect(cameFrom: string | null, port: Port): string {
  const path = cameFrom === '/perception' || cameFrom === '/drive/perception' ? '/drive' : cameFrom;
  const m = MODULES.find((x) => x.group && path === `/${x.id}`);
  return m && !blockedOn(m, port) ? `/${m.id}` : '/overview';
}

/** 历史记录的附带数据里记着的来处（跳到连接页时 Root 写的 from） */
export const cameFromOf = (state: unknown): string | null => {
  const from = (state as { from?: unknown } | null)?.from;
  return typeof from === 'string' ? from : null;
};

export interface HoldRules {
  /** 要跳去的网址；null 不跳 */
  redirect: string | null;
  /** 跳到连接页时，从哪一页来的（连上以后回去）；放在历史记录的附带数据里，不写进网址 */
  from: string | null;
  /** 菜单里别的页点不了 */
  navLocked: boolean;
  /** "断开"、"回连接页"点不了 */
  leaveLocked: boolean;
}

export interface HoldInput {
  reconnecting?: boolean;
  holder: Holder | null;
  /** 连着机器鸭时是哪种连法；没连着（包括正在连）是 null */
  connected: Port | null;
  pathname: string;
  /** 正在刷时开始刷的网址 */
  pinned: string | null;
  /** 历史记录里记着的来处（cameFromOf）：连接页连上以后回去 */
  cameFrom: string | null;
}

/** 文件开头那张表：谁占着、连没连着、在哪个网址 → 跳不跳、锁不锁 */
export function holdRules({ holder, connected, pathname, pinned, cameFrom, reconnecting = false }: HoldInput): HoldRules {
  const busy = holder?.busy ?? false;
  const frame = frameOf(pathname);
  const redirect =
    busy && pinned
      ? pathname === pinned
        ? null
        : pinned
      : frame === 'menu'
        ? (reconnecting && !holder ? null : menuRedirect(pathname, connected, holder?.module ?? null))
        : frame === 'connect' && connected
          ? backFromConnect(cameFrom, connected)
          : null;
  const from = redirect === '/connect' ? pathname : null;
  return { redirect, from, navLocked: busy || (frame === 'menu' && !connected), leaveLocked: busy };
}

/** 连着机器鸭时是哪种连法，没连着是 null（holdRules 的 connected） */
export const useConnected = (): Port | null => useDuck((s) => (s.phase === 'online' ? s.port : null));

/** 快照用字符串：内容没变时 React 不会重画 */
const holderKey = (): string => {
  const h = screenHolder();
  return h ? `${h.module.id}${h.busy ? ':busy' : ''}` : '';
};

/** 正在占住屏幕的模块；哪个模块占、是不是正在刷变了就重画 */
export function useScreenHolder(): Holder | null {
  const key = useSyncExternalStore(subscribeHolders, holderKey);
  if (!key) {
    return null;
  }
  const [id, busy] = key.split(':');
  const module = moduleById(id!);
  return module ? { module, busy: busy === 'busy' } : null;
}

/**
 * 正在刷（busy）的那一页的网址：开始刷时在哪，刷完之前一直停在那。
 * "正在刷"一开始就记下当时的网址（菜单里的 /firmware、入口进的 /tool/usbRecovery 都行）。只有 Root 用：它管跳转
 */
export function usePinnedPath(busy: boolean, pathname: string): string | null {
  const [pinned, setPinned] = useState<string | null>(null);
  if (busy && pinned === null) {
    setPinned(pathname);
  } else if (!busy && pinned !== null) {
    setPinned(null);
  }
  return busy ? (pinned ?? pathname) : null;
}

/**
 * 正在刷时拦住换页（浏览器的后退、前进，页面自己跳）：网址退回原样，页面不被卸下。被拦住的那次直接作废。
 * 只有正在刷时 Root 才装上它：装着拦截器时，地址栏里手改网址 React Router 会报警告（它拦不住那种，由 holdRules 拉回）；
 * React Router 一次也只能有一个拦截器
 */
export function BlockLeaving({ pinned }: { pinned: string }): null {
  const blocker = useBlocker(({ nextLocation }) => nextLocation.pathname !== pinned);
  useEffect(() => {
    if (blocker.state === 'blocked') {
      blocker.reset();
    }
  }, [blocker]);
  return null;
}

/** 顶栏、菜单用：谁占着，菜单锁不锁，断开、回连接页能不能点（跳转由 Root 管） */
export function useHold(): HoldRules & { holder: Holder | null } {
  const holder = useScreenHolder();
  const connected = useConnected();
  const { pathname, state } = useLocation();
  return { holder, ...holdRules({ holder, connected, pathname, pinned: null, cameFrom: cameFromOf(state) }) };
}
