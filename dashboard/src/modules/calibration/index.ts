// 标定模块：关节零点、IMU 安装角（CALIBRATE）。算法都在固件里，这里走流程、显示结果。

import { lazy } from 'react';
import type { DuckModule } from '../types';
import { calibrationRule } from './rule';
import { createCalibrationSim } from './sim';
import { strings } from './strings';

export const calibrationModule: DuckModule = {
  id: 'calibration',
  group: 'tune',
  order: 10,
  rule: calibrationRule,
  strings,
  Page: lazy(() => import('./CalibrationPage').then((m) => ({ default: m.CalibrationPage }))),
  createSim: createCalibrationSim,
};

/** 三维整机模型的画面和"跟着真机动"的读数：概览页也用。画面的代码（three.js）打开用到它的页面才下载 */
export const RobotStage = lazy(() => import('./RobotStage').then((m) => ({ default: m.RobotStage })));
export { useLivePose } from './useLivePose';
