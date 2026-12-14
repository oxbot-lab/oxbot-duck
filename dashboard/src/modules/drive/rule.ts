import type { FeatureRule } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';

/** 控制（DRIVE）：USB 和蓝牙都行，机器鸭上着力也能用（就是用来让它站起、走路的） */
export const driveRule: FeatureRule = { opcode: Op.DRIVE, limpOnly: false };
