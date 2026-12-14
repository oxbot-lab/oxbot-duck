import { segmentOf as jointOfPart } from '../../../src/modules/calibration/kinematics';
import type { PartInfo } from '../data/types';

export { poseSegments } from '../../../src/modules/calibration/kinematics';
export const segmentOf = (part: Pick<PartInfo, 'id' | 'module'>): number => jointOfPart(part.id, part.module);
