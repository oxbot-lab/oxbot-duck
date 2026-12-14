import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** 看遥控器：读 RC，USB 和蓝牙都行，上着力也能看 */
export const receiverRule: FeatureRule = { opcode: Op.RC, limpOnly: false };

/** 对频（RX_BIND）：USB 和蓝牙都行，只在松力时 */
export const rxBindRule: FeatureRule = { opcode: Op.RX_BIND, limpOnly: true };

/** 换开关（SWITCHES）：USB 和蓝牙都行；保存只在松力时 */
export const switchesRule: FeatureRule = { opcode: Op.SWITCHES, limpOnly: true };
