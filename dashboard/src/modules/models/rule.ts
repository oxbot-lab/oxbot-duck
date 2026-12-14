import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** 换模型（MODELS）：USB 和蓝牙都行，只在松力时 */
export const modelsRule: FeatureRule = { opcode: Op.MODELS, limpOnly: true };
