// 遥控器模块：板载 ELRS 接收机的链路和 16 个通道（RC 由核心轮询），每个动作用哪个开关（SWITCHES），加上对频（RX_BIND）。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { receiverRule } from './rule';
import { createReceiverSim } from './sim';
import { strings } from './strings';

export const receiverModule: DuckModule = {
  id: 'receiver',
  group: 'status',
  order: 20,
  rule: receiverRule,
  strings,
  Page: lazy(() => import('./ReceiverPage').then((m) => ({ default: m.ReceiverPage }))),
  createSim: createReceiverSim,
};
