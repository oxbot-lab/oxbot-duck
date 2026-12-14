// 现在能做什么：由三件事决定。
//
// 1. 连的是哪种连接。duck-onboard 的命令 USB 和蓝牙都能发，固件不分口。
//    规则里写了 usbOnly 的只有 USB 能用（现在没有这样的功能）。
// 2. 板子有没有这条命令。连上以后读一次 INFO，它的命令表说每条命令有没有、是第几版：
//    表里没有（0）的功能整页不能用，比如 GPS 插座没设成语音板时的声音。
//    本配置器要求兼容的协议版本：旧固件连不上（INFO、STATUS 解不出来），到连接页的入口重刷。
// 3. 机器鸭是不是松力。读舵机、标定、对频、换模型、刷固件都只在松力时允许。
//
// 安全规则只在固件里：这里只是为了不让用户点一个注定被拒绝的按钮。固件回失败（NOT_NOW、NO_COMMAND……，带着原因）时照样如实提示。

import type { Opcode } from '../protocol/commands';
import type { DuckInfo } from '../protocol/info';
import { commandVersion } from '../protocol/info';
import type { DuckStatus } from '../protocol/status';
import { BusUser, isLimp } from '../protocol/status';
import type { Port } from '../transport/transport';


/** 一个功能什么时候能用。每个模块在自己的 rule.ts 里写一份（src/modules/types.ts 的 rule） */
export interface FeatureRule {
  /** 这个功能发的 duck-onboard 命令 */
  opcode: Opcode;
  /** 这个功能要这条命令至少是第几版（INFO 命令表里的数）；不填是 1 */
  minVersion?: number;
  /** 只有 USB 能用（更新固件：写入走 WebUSB 上的 ROM DFU） */
  usbOnly?: boolean;
  limpOnly: boolean;
}

/**
 * 为什么不能用：
 * - port：要用 USB 连接（规则里的 usbOnly）；
 * - firmware：板子现在没有这个功能（INFO 的命令表里没有这条命令，或者版本不够）；
 * - checking：还在读状态和 INFO；
 * - notLimp：机器鸭上着力，先把 CH5 拨到关；
 * - leased：机器鸭松着力，但另一条连接正在直接控制舵机（ARM 着，STATUS 的"谁在用舵机"）。
 * 前三种整页不能用；notLimp、leased 页面能看，只是动作按钮不能按。
 */
export type Blocker = 'port' | 'firmware' | 'checking' | 'notLimp' | 'leased';

/** 整页不能用、菜单上要写出原因的那几种 */
export const locksPage = (blocker: Blocker | null): blocker is 'port' | 'firmware' => blocker === 'port' || blocker === 'firmware';

export interface DeviceFacts {
  port: Port;
  status: DuckStatus | null;
  /** 连上以后读到的 INFO；null 是还没读到 */
  info: DuckInfo | null;
}

/** 只看连接方式：这种连法下这个功能根本用不了（和固件、松力无关）。连接页按它写"哪些要用 USB / 蓝牙" */
export function portBlocker(rule: FeatureRule, port: Port): 'port' | null {
  if (rule.usbOnly && port !== 'usb') {
    return 'port';
  }
  return null;
}

/** 这个功能的页面能不能打开 */
export function pageBlocker(rule: FeatureRule, facts: DeviceFacts): Exclude<Blocker, 'notLimp' | 'leased'> | null {
  const byPort = portBlocker(rule, facts.port);
  if (byPort) {
    return byPort;
  }
  if (!facts.status || !facts.info) {
    return 'checking';
  }
  return commandVersion(facts.info, rule.opcode) >= (rule.minVersion ?? 1) ? null : 'firmware';
}

/** 这个功能的动作现在能不能做 */
export function actionBlocker(rule: FeatureRule, facts: DeviceFacts): Blocker | null {
  const page = pageBlocker(rule, facts);
  if (page) {
    return page;
  }
  if (rule.limpOnly && facts.status) {
    // 走路状态机占着舵机时状态一定不是松力的那几种；这里自己的租约（舵机设置正在做）不锁
    if (!isLimp(facts.status)) {
      return 'notLimp';
    }
    if (facts.status.bus_user === BusUser.OTHER_LEASE) {
      return 'leased';
    }
  }
  return null;
}
