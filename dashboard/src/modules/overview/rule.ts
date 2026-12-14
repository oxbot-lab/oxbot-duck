import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** 概览这一页本身不受限制（index.ts 的 rule 是 null）；这是页上读舵机那一块的规则。
 * 读舵机（SERVO_INFO）：USB 和蓝牙都行，只在松力时（上着力时板子回 NOT_NOW / WALKING） */
export const servosRule: FeatureRule = { opcode: Op.SERVO_INFO, limpOnly: true };
