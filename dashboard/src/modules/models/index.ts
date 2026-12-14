// 模型模块：片外 Flash 里的模型（走路模型在位置 0，动作在 1–14），从模型库或文件装、换、删（MODELS）。
// USB 和蓝牙都行。菜单上"模型"旁边标着模型库里几个动作能装上。
// 别的地方经这个文件用它：模块描述、"正在装模型吗"，和控制、开关、概览几页要的"板上每个位置装着什么、叫什么"。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { useUpdateCount } from './queries';
import { modelsRule } from './rule';
import { createModelsSim } from './sim';
import { strings } from './strings';

export const modelsModule: DuckModule = {
  id: 'models',
  group: 'maintain',
  order: 10,
  rule: modelsRule,
  strings,
  Page: lazy(() => import('./ModelsPage').then((m) => ({ default: m.ModelsPage }))),
  createSim: createModelsSim,
  useNavBadge: useUpdateCount,
};

export { useModels } from './store';
export { modelInfosKey, useModelInfos } from './queries';
export { ACTION_SLOTS, byHand, Command, isWalkModel, ParamFlag, SlotState, Trigger, WALK_SLOT } from './protocol';
export type { ModelInfo } from './protocol';
export { recommendedChannel, recommendedCues, slotName } from './logic';
export type { SlotName } from './logic';
