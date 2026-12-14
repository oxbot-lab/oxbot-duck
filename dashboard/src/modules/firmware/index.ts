// 固件模块：更新飞控（机器鸭）的固件。经 USB：BOOTLOADER 进 ROM DFU，再用 WebUSB 的 DfuSe 擦写、读回校验；
// 经蓝牙：交给板上蓝牙芯片写（芯片的命令在 protocol.ts）。跟网页一起发布的固件版本在 releases.ts。
// 别的地方经这个文件用它：模块描述，里面有"更新中一直停在固件页"（hold，外壳按它显示、"返回连接页"按它放开）；
// 还有给连接页入口"用 USB 救回主控"（模块 usbRecovery）用的卡片和新建一份刷写状态。
// 更新时独占板子（services/board.ts 的 claimBoard），别的长任务（装模型……）这时不开始。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { firmwareRule } from './rule';
import { createFirmwareChip } from './sim';
import { sessionFirmware } from './store';
import { strings } from './strings';
import { useFirmwareUpdate } from './update';

export const firmwareModule: DuckModule = {
  id: 'firmware',
  group: 'maintain',
  order: 20,
  rule: firmwareRule,
  // 更新途中板子重启进 DFU、USB 断开；刷完板子没回来：都一直显示固件页
  hold: sessionFirmware.hold,
  // 连上以后有新版本就弹框
  useUpdateOffer: useFirmwareUpdate,
  strings,
  Page: lazy(() => import('./FirmwarePage').then((m) => ({ default: m.FirmwarePage }))),
  // 演示的蓝牙板子上的蓝牙芯片：经蓝牙更新固件时由它写
  createChip: createFirmwareChip,
};

/** 开发用的遥控通道读状态用 */
export { sessionFirmware } from './store';

/** 用 USB 救回主控板那一页用：刷写状态和卡片 */
export type { FirmwareFlash } from './store';
export { createFirmwareFlash } from './store';
export { FileCard, ProgressCard } from './FlashCards';
