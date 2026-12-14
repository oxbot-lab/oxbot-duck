// 舵机设置模块：经 AIO45 给一颗舵机回中（写位置偏移）、改编号，代替 URT-2 调试板；全身 15 颗一起回中只给引导标定用（centerWholeDuck）。
// 只发 EXCHANGE 和 ARM，舵机包只能用 protocol/servoBus.ts 编，编不出让舵机用力的写。

import { lazy } from 'react';
import type { DuckConnection } from '../../services';
import type { DuckModule } from '../types';
import { ServoBus, ServoSetup } from './flow';
import { DUCK_IDS } from './protocol';
import { servoSetupRule } from './rule';
import { createServoSetupSim, currentDemoBus, demoServos } from './sim';
import type { SetupNote } from './store';
import { noteFor } from './store';
import { strings } from './strings';

export { servoSetupRule };
export type { SetupNote };
export type { ServoSetupKey } from './strings';

/**
 * 全身回中，给别的模块用（引导标定的"把现在的位置设为零点"）：把机器鸭的 15 颗舵机现在的位置都写成中位，舵机不转。
 * 不另外扫描：缺一颗、有一颗在动就一颗都不写（flow.ts 的 centerDuck）。成功返回 null，
 * 出了问题返回页面上要显示的提示（词条在本模块的命名空间）。EXCHANGE 和 ARM 只从这个模块发，别的模块要回中都走这里。
 */
export async function centerWholeDuck(
  connection: Pick<DuckConnection, 'request' | 'stop'>,
  onProgress?: (done: number, total: number) => void,
): Promise<SetupNote | null> {
  try {
    await new ServoSetup(new ServoBus(connection)).centerDuck(DUCK_IDS, onProgress);
    return null;
  } catch (error) {
    return noteFor(error);
  }
}

/** 演示里模拟的舵机口上默认只挂一颗：换成机器鸭的 15 颗，全身回中才做得下去（引导标定的演示用） */
export function putDemoDuckOnBus(): void {
  currentDemoBus()?.replace(demoServos('duck'));
}

export const servoSetupModule: DuckModule = {
  id: 'servoSetup',
  group: 'tune',
  order: 40,
  rule: servoSetupRule,
  strings,
  Page: lazy(() => import('./ServoSetupPage').then((m) => ({ default: m.ServoSetupPage }))),
  createSim: createServoSetupSim,
};
