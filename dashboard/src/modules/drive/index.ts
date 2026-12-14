// 控制模块：网页当遥控器（DRIVE）：站起、松力、走、转向、张嘴、四个动作。
// 谁先让机器鸭站起来听谁的；网页不再发（关了这一页、切走、蓝牙断了），机器鸭 1 秒后松力，和遥控器丢了一样。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { driveRule } from './rule';
import { createDriveSim } from './sim';
import { strings } from './strings';

export const driveModule: DuckModule = {
  id: 'drive',
  group: 'status',
  order: 15,
  rule: driveRule,
  strings,
  Page: lazy(() => import('./DrivePage').then((m) => ({ default: m.DrivePage }))),
  createSim: createDriveSim,
};
