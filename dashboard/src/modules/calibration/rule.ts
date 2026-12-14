import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/**
 * 标定（CALIBRATE）：USB 和蓝牙都行，只在松力时。
 * 板子有 CALIBRATE 就行：第一个版本发出去以前所有命令都是 1，这里的解码只认这一版（protocol.ts）
 */
export const calibrationRule: FeatureRule = { opcode: Op.CALIBRATE, limpOnly: true };
