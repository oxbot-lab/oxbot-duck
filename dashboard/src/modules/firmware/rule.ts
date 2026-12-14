import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/**
 * 更新固件：先发 BOOTLOADER 让板子重启进 ROM 的引导程序，只在松力时。USB 上用 WebUSB 的 DFU 写；
 * 蓝牙上交给板上蓝牙芯片写（flow.ts 的 flashOverBluetooth）
 */
export const firmwareRule: FeatureRule = { opcode: Op.BOOTLOADER, limpOnly: true };
