// 用 USB 救回主控：连接页入口打开的那一页，不在菜单里。不用先连机器鸭：按住 BOOT 键插 USB 线让主控进 ROM DFU，
// 再刷机器鸭固件（最新的一份，或者自己编的 .bin）。板子没反应、刷到一半断了、板上不是机器鸭固件时用。
// 卡片、流程、刷写状态用固件模块的；别的地方经这个文件用它：模块描述，里面有入口（entry）、刷写中占住屏幕（hold）。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { recoveryFlash } from './store';
import { strings } from './strings';

export const usbRecoveryModule: DuckModule = {
  id: 'usbRecovery',
  rule: null,
  strings,
  Page: lazy(() => import('./RecoveryPage').then((m) => ({ default: m.RecoveryPage }))),
  // 固件装到一半断了、主控板没有固件时，线上只有这一页能救回来：连接页上一直列着
  entry: { available: () => 'usb' in navigator },
  hold: recoveryFlash.hold,
};

/** 开发用的遥控通道读状态用 */
export { recoveryFlash } from './store';
