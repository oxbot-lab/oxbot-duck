// 概览模块：机器鸭的状态一览，跟着真机动的三维模型，和 15 个舵机的读数。页面本身不受端点、固件限制；
// 读舵机（SERVO_INFO）是这个模块自己的命令，只在松力时发（rule.ts）。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { createServosSim } from './sim';
import { strings } from './strings';

export const overviewModule: DuckModule = {
  id: 'overview',
  group: 'status',
  order: 10,
  rule: null,
  strings,
  Page: lazy(() => import('./OverviewPage').then((m) => ({ default: m.OverviewPage }))),
  createSim: createServosSim,
};
