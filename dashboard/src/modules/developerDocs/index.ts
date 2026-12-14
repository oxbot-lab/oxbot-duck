import { lazy } from 'react';
import type { DuckModule } from '../types';
import { chapters, chapterStrings, type Chapter } from './strings';

// 一本手册一个文件夹，每章是一页（一个 DuckModule）。每章的页面和文字在它自己的 XxxPage.tsx 里，各自单独打包
const pages: Record<Chapter, DuckModule['Page']> = {
  devGuide: lazy(() => import('./DevGuidePage').then((m) => ({ default: m.DevGuidePage }))),
  audioDev: lazy(() => import('./AudioDevPage').then((m) => ({ default: m.AudioDevPage }))),
  aio45Pins: lazy(() => import('./Aio45PinsPage').then((m) => ({ default: m.Aio45PinsPage }))),
  hostProtocol: lazy(() => import('./HostProtocolPage').then((m) => ({ default: m.HostProtocolPage }))),
};

export const developerModules: DuckModule[] = (Object.keys(chapters) as Chapter[]).map((id, order) => ({
  id, order, group: 'developer', rule: null,
  // 连接页上先不列：部署出去的网页用网址 #/tool/devGuide 也打不开，npm run dev 里能打开；以后要列改回 listed: order === 0（同一本手册只列第一章）
  entry: { listed: false },
  strings: chapterStrings(id),
  Page: pages[id],
}));
