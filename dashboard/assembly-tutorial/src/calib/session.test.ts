import { afterEach, describe, expect, it, vi } from 'vitest';
import { CalKind, RefPose } from '../../../src/modules/calibration/protocol';
import { Op } from '../../../src/protocol/commands';
import { decodeStatus } from '../../../src/protocol/status';
import { useBench } from '../servoid/bench';
import { calProgress, calibrationFor, saveCalibration, startImuSample, useCal } from './session';

describe('教程工作台与模拟板一起做标定', () => {
  afterEach(() => {
    useBench.getState().disconnect();
    vi.useRealTimers();
  });

  it('两种标定都要等板子保存成功才算完成，换连接清空记录', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    useBench.getState().useDemo();
    const link = useBench.getState().link!;
    const flow = calibrationFor(link);
    await vi.advanceTimersByTimeAsync(1);
    expect(useCal.getState().state.active?.block?.joints).toHaveLength(15);
    expect(decodeStatus(await link.request(Op.STATUS)).position).toHaveLength(15);

    await flow.startJoints(0x7fff, RefPose.MODEL_ZERO);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calProgress()).toMatchObject({ preview: CalKind.JOINTS, saved: 0 });
    await saveCalibration(link, CalKind.JOINTS);
    expect(calProgress().saved).toBe(CalKind.JOINTS);

    await startImuSample(link, 'level');
    await vi.advanceTimersByTimeAsync(11_000);
    await startImuSample(link, 'nose');
    await vi.advanceTimersByTimeAsync(11_000);
    expect(calProgress()).toMatchObject({ preview: CalKind.IMU, poses: 3, saved: CalKind.JOINTS });
    await saveCalibration(link, CalKind.IMU);
    expect(calProgress().saved).toBe(CalKind.JOINTS | CalKind.IMU);
    useBench.getState().disconnect();
    expect(calProgress()).toMatchObject({ preview: 0, poses: 0, saved: 0 });
  });
});
