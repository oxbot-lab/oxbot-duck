// 三维模型跟着真机动要的读数：每来一份 STATUS，算出十五个关节的角度、机身的倾斜和相对转向，放进一个 ref，
// 画面（scene.ts）每一帧自己去读。不经过 React 的状态：每 0.1 秒一份的 STATUS 不让页面重画。
// 给别的页面用（概览页上那个跟着真机动的模型）；引导标定的整机检查还要数"动过哪些关节"，用它自己那一套（Guide.tsx）。

import type { RefObject } from 'react';
import { useEffect, useRef } from 'react';
import { rawToDeg } from '../../protocol/calibration';
import { JOINTS } from '../../protocol/joints';
import { useServices } from '../../services';
import { LiveTracker } from './logic';
import type { LivePose } from './scene';

const JOINT_IDS = JOINTS.map((j) => j.id);

export function useLivePose(): RefObject<LivePose | null> {
  const { duck } = useServices();
  const pose = useRef<LivePose | null>(null);
  useEffect(() => {
    const tracker = new LiveTracker(JOINT_IDS);
    const push = () => {
      const { status, calibration } = duck.getState();
      if (!status) {
        pose.current = null;
        return;
      }
      const deg: Record<number, number> = {};
      JOINTS.forEach((joint, k) => {
        const cal = calibration?.joints[joint.id];
        const raw = status.position[k];
        // 原始值 0 是"没有读数"（舵机没上电，或者这个固件松力时不填）
        if (cal && raw) {
          deg[joint.id] = rawToDeg(cal, raw);
        }
      });
      const view = tracker.feed({
        now_ms: status.now_ms,
        grav: status.imu_valid && status.grav.some((v) => v !== 0) ? status.grav : null,
        gyro_rad: status.gyro_rad,
        deg: Object.keys(deg).length === JOINTS.length ? deg : null,
      });
      pose.current = { grav: view.grav, yaw: tracker.heading, deg: view.deg };
    };
    push();
    const stop = duck.subscribe(push);
    return () => {
      stop();
      pose.current = null;
    };
  }, [duck]);
  return pose;
}
