// 声音模块：放音频板（YX9100）上的声音、调音量、停止，查询音频板（SOUND）。
// 别的地方经这个文件用：模块描述；"写入音频板"模块要的曲目表（写进去的就是这里放的那几首）。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { soundRule } from './rule';
import { createSoundSim } from './sim';
import { strings } from './strings';

export const soundModule: DuckModule = {
  id: 'sound',
  group: 'tune',
  order: 30,
  rule: soundRule,
  entry: {},
  strings,
  Page: lazy(() => import('./SoundPage').then((m) => ({ default: m.SoundPage }))),
  createSim: createSoundSim,
};

export type { Track } from './tracks';
export { FOLDER_NAME, fileNameOf, TRACKS, trackUrl } from './tracks';
