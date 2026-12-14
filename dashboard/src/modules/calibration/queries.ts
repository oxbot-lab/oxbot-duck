// 发标定命令。标定是一串有先后的步骤，由 flow.ts 的 CalibrationFlow 走；这里只有"发一条、解回复"，和把它接到页面上的钩子。

import { useEffect, useMemo } from 'react';
import { useStore } from 'zustand';
import type { DuckConnection } from '../../services';
import { Op } from '../../protocol/commands';
import { useSession } from '../../services';
import type { CalibrationActions, CalibrationState } from './flow';
import { CalibrationFlow, INITIAL_CALIBRATION } from './flow';
import type { CalReply } from './protocol';
import { decodeCalibrate } from './protocol';

type Link = Pick<DuckConnection, 'request'>;

/** 采样、保存要板子多干一会儿，蓝牙上回复也长 */
const EXTRA_MS = 500;

export async function askCalibrate(link: Link, payload: Uint8Array): Promise<CalReply> {
  return decodeCalibrate(await link.request(Op.CALIBRATE, payload, { extraMs: EXTRA_MS }));
}

/** flow：这次连接上的流程本身，一键设零点要等它采样结束（store.ts 的 setZeroHere）；没连接时是 null */
export type CalibrationView = CalibrationState & CalibrationActions & { flow: CalibrationFlow | null };

const idle = async () => {};
const NOT_CONNECTED: CalibrationActions = { startJoints: idle, startImu: idle, cancel: idle, save: idle, reset: idle };
const EMPTY = new CalibrationFlow({ ask: () => Promise.reject(new Error('not connected')), jointTableChanged: idle, pollEveryMs: 1000 });

/** 这次连接上的标定流程：页面打开时读一遍，离开时停下轮询 */
export function useCalibration(): CalibrationView {
  const { session } = useSession();
  const flow = useMemo(
    () =>
      session
        ? new CalibrationFlow({
            ask: (payload) => askCalibrate(session, payload),
            jointTableChanged: () => session.refreshCalibration(),
            pollEveryMs: session.timing.pollEveryMs,
          })
        : null,
    [session],
  );
  useEffect(() => {
    if (!flow) {
      return;
    }
    void flow.start();
    return () => flow.dispose();
  }, [flow]);
  const state = useStore((flow ?? EMPTY).store);
  return useMemo(
    () => ({
      ...(flow ? state : INITIAL_CALIBRATION),
      flow,
      ...(flow
        ? {
            startJoints: (mask: number, pose: number) => flow.startJoints(mask, pose),
            startImu: (step: 'level' | 'nose') => flow.startImu(step),
            cancel: () => flow.cancel(),
            save: (kinds: number) => flow.save(kinds),
            reset: (kinds: number) => flow.reset(kinds),
          }
        : NOT_CONNECTED),
    }),
    [flow, state],
  );
}
