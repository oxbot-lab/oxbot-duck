// 写入音频板模块：把声音模块的那几首写进插在电脑上的音频板（YX9100，U 盘），用 Chrome 的 showDirectoryPicker。
// 不碰机器鸭（写的时候音频板从机身上拔下来，插在电脑上），所以没有规则（rule），也不在菜单里：
// 只从连接页"不连 Oxbot Duck 也能用"那一排的入口进（#/tool/audioBoard），声音页、开发文档链到这里。
// 正在写的时候占住这一页（hold）：空板要写九分钟左右，写到一半走开、没人看着，盘容易被拔掉。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { writerHold } from './store';
import { strings } from './strings';

export const audioBoardModule: DuckModule = {
  id: 'audioBoard',
  rule: null,
  entry: {},
  hold: writerHold,
  strings,
  Page: lazy(() => import('./AudioBoardPage').then((m) => ({ default: m.AudioBoardPage }))),
};
