import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/**
 * 声音（SOUND）：USB 和蓝牙都行，走路时也能放。只有 GPS 插座设成语音板时有：
 * 设成开发板或不用时，INFO 的命令表里没有这条命令，整页不能用。
 */
export const soundRule: FeatureRule = { opcode: Op.SOUND, limpOnly: false };
