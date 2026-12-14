import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** USB 和蓝牙都行（蓝牙要 支持该命令的固件：手机口只许不让舵机用力的写）；机器鸭松力时才能扫描和写 */
export const servoSetupRule: FeatureRule = { opcode: Op.EXCHANGE, limpOnly: true };
