import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** GPS 插座给谁用（AUX_PORT）：USB 和蓝牙都行，保存只在松力时 */
export const auxPortRule: FeatureRule = { opcode: Op.AUX_PORT, limpOnly: true };
