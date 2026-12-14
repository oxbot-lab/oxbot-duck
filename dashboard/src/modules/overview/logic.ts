// 概览页舵机那一块的判断：读失败怎么提示、一个舵机都没读到、汇总、位置在不在标定窗口里。纯函数，Node 里能测。

import type { JointCalibration } from '../../protocol/calibration';
import type { BoardReason, Failure } from '../../protocol/errors';
import { ClosedError, failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import type { ServoReading } from './protocol';
import { ServoResult } from './protocol';
import type { OverviewKey } from './strings';

/**
 * 读失败的提示。正在重读时不提示（结果马上就有）；连接断了不提示（会回到连接页）。
 * 板子回的失败按原因说（reason，页面用 why() 填进 {reason}）：上着力、有程序占着舵机……
 */
export function readProblem(error: unknown, reading: boolean): { key: OverviewKey; reason?: BoardReason; failure?: Failure } | null {
  if (!error || reading || error instanceof ClosedError) {
    return null;
  }
  if (error instanceof ReplyError) {
    return { key: 'servos.refused', reason: reasonOf(error) };
  }
  return { key: 'servos.failed', failure: failureOf(error) };
}

/**
 * 一个舵机都没读到：多半是舵机没上电（只插了 USB、没接电池）。
 * 真板上这时 15 个都回"总线错误"，不是"没回应"，所以看的是"没有一个读到"。
 */
export const allSilent = (rows: readonly ServoReading[] | null): boolean => !!rows?.length && rows.every((r) => r.result !== ServoResult.OK);

export interface ServoSummary {
  answered: number;
  total: number;
  voltMin: number;
  voltMax: number;
  hottest: number;
  /** 状态字节不是 0 的舵机有几个 */
  alarms: number;
}

/** 读到的舵机的汇总；一个都没读到是 null */
export function summarize(rows: readonly ServoReading[]): ServoSummary | null {
  const ok = rows.filter((r) => r.result === ServoResult.OK);
  if (!ok.length) {
    return null;
  }
  const volts = ok.map((r) => r.voltage_v!);
  return {
    answered: ok.length,
    total: rows.length,
    voltMin: Math.min(...volts),
    voltMax: Math.max(...volts),
    hottest: Math.max(...ok.map((r) => r.temperature_c!)),
    alarms: ok.filter((r) => r.status).length,
  };
}

/** 机器鸭的三部分，按舵机编号分：左腿 20–24、右腿 10–14、头 30–34 */
export const BODY_PARTS = [
  { part: 'leftLeg', ids: [20, 21, 22, 23, 24] },
  { part: 'rightLeg', ids: [10, 11, 12, 13, 14] },
  { part: 'head', ids: [30, 31, 32, 33, 34] },
] as const;
export type BodyPart = (typeof BODY_PARTS)[number]['part'];

/** 把每个关节的一行按三部分分好，部分里照舵机编号排；不属于哪一部分的关节不出现 */
export function byPart<T extends { joint: { id: number } }>(rows: readonly T[]): { part: BodyPart; rows: T[] }[] {
  return BODY_PARTS.map(({ part, ids }) => ({
    part,
    rows: ids.flatMap((id) => rows.filter((row) => row.joint.id === id)),
  }));
}

/** 腿上的关节在自己那一部分里不用再写左右：left_hip_pitch → hip_pitch；头上的不变 */
export const shortJointName = (name: string): string => name.replace(/^(left|right)_/, '');

/** 原始位置在不在关节标定的窗口（限位）外面；没有读数（0）、没有标定时不算 */
export const overLimit = (raw: number | null, cal: JointCalibration | undefined): boolean =>
  raw !== null && raw !== 0 && !!cal && (raw < cal.goal_min_raw || raw > cal.goal_max_raw);

/**
 * 一个关节现在的原始位置：STATUS 里有就用它（每 0.1 秒一份），STATUS 里是 0（有的固件松力时不填）就用读舵机读到的。
 * 都没有是 null。
 */
export function jointRaw(statusRaw: number | undefined, reading: ServoReading | undefined): number | null {
  if (statusRaw) {
    return statusRaw;
  }
  return reading?.result === ServoResult.OK ? reading.position! : null;
}
