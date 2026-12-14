// 所有页面的注册表：菜单、路由、模块词条的命名空间、演示用模拟板子的命令处理、
// 连接页的说明（哪些页要用 USB / 蓝牙）和"不连 Oxbot Duck 也能用"的入口，都从这里生成。
//
// 网址决定外壳（router.tsx）：#/connect 连接页；#/<id> 菜单里的页，要连着机器鸭；#/tool/<id> 从连接页入口进的页，
// 简单外壳，连没连着机器鸭都一样。连接变了只决定"跳不跳到连接页"，不换外壳。谁占着屏幕、跳去哪在 screenHold.ts。
//
// 加一页：在 src/modules/<id>/ 照 src/modules/types.ts 的约定写好，经它的 index.ts 导出 DuckModule，然后在下面的 MODULES 里加一行。

import { portBlocker } from '../capabilities/capabilities';
import { registerStrings } from '../i18n';
import { audioBoardModule } from '../modules/audioBoard';
import { auxPortModule } from '../modules/auxPort';
import { calibrationModule } from '../modules/calibration';
import { developerModules } from '../modules/developerDocs';
import { driveModule } from '../modules/drive';
import { firmwareModule } from '../modules/firmware';
import { modelsModule } from '../modules/models';
import { overviewModule } from '../modules/overview';
import { perceptionStrings } from '../modules/perception';
import { receiverModule } from '../modules/receiver';
import { servoSetupModule } from '../modules/servoSetup';
import { soundModule } from '../modules/sound';
import { usbRecoveryModule } from '../modules/usbRecovery';
import type { DuckModule, NavGroup } from '../modules/types';
import type { SimChip, SimHandler } from '../sim/handler';
import type { Port } from '../transport/transport';

export const MODULES: readonly DuckModule[] = [
  overviewModule,
  driveModule,
  receiverModule,
  calibrationModule,
  auxPortModule,
  soundModule,
  servoSetupModule,
  modelsModule,
  audioBoardModule,
  firmwareModule,
  usbRecoveryModule,
  ...developerModules,
];

export const NAV_GROUPS: readonly NavGroup[] = ['status', 'tune', 'maintain', 'developer'];

export const pagesIn = (group: NavGroup): DuckModule[] => MODULES.filter((m) => m.group === group).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

export const moduleById = (id: string): DuckModule | undefined => MODULES.find((m) => m.id === id);

/** 启动时调用一次：把各模块的词条注册成 i18next 命名空间 */
export function registerModuleStrings(): void {
  registerStrings('perception', perceptionStrings);
  for (const m of MODULES) {
    registerStrings(m.id, m.strings);
  }
}

/** 演示用的模拟板子上，各模块怎么回答自己的命令；整页共用一份 */
export const createDemoHandlers = (): SimHandler[] => MODULES.flatMap((m) => m.createSim?.() ?? []);

/** 演示的蓝牙板子上，板上蓝牙芯片自己的命令（ABF3/ABF4）由哪个模块回答；整页共用一份 */
export const createDemoChip = (): SimChip | null => MODULES.find((m) => m.createChip)?.createChip?.() ?? null;

/** 这种连法下整页用不了的模块（蓝牙口不放行它的命令，或者它只有蓝牙有）：连接页的说明由它生成，加了页面不用改连接页 */
export const pagesBlockedOn = (port: Port): DuckModule[] => MODULES.filter((m) => m.rule && portBlocker(m.rule, port));

/** 连接页"不连 Oxbot Duck 也能用"那一排：模块声明的入口，这个浏览器用不了的不列 */
export const connectEntries = (): DuckModule[] => MODULES.filter((m) => m.entry && m.entry.listed !== false && (m.entry.available?.() ?? true));

/** 从连接页入口进的页的网址：简单外壳，连没连着机器鸭都一样 */
export const toolPath = (m: DuckModule): string => `/tool/${m.id}`;

/**
 * #/tool/<id> 是哪个模块：只有声明了入口的才能这样打开。连接页上不列的（listed: false），
 * 部署出去的网页用网址也打不开，只有 npm run dev 里能打开
 */
export const toolModule = (id: string | undefined): DuckModule | undefined =>
  MODULES.find((m) => m.entry && m.id === id && (m.entry.listed !== false || import.meta.env.DEV));
