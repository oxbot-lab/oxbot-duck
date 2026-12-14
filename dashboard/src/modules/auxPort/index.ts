// 外接设备模块：板上 GPS 插座的串口给语音板、给一块开发板（Radxa、树莓派等）、还是不用（AUX_PORT）。
// USB 和蓝牙都行。同一份固件，改了以后板子重启才生效。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { auxPortRule } from './rule';
import { createAuxPortSim } from './sim';
import { strings } from './strings';

export const auxPortModule: DuckModule = {
  id: 'auxPort',
  group: 'tune',
  order: 25,
  rule: auxPortRule,
  strings,
  Page: lazy(() => import('./AuxPortPage').then((m) => ({ default: m.AuxPortPage }))),
  createSim: createAuxPortSim,
};
