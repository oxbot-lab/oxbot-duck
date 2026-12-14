import { create } from 'zustand';
import { CalibrationFlow, INITIAL_CALIBRATION, type CalibrationState } from '../../../src/modules/calibration/flow';
import { decodeCalibrate, CalKind } from '../../../src/modules/calibration/protocol';
import { Op } from '../../../src/protocol/commands';
import { PORT_TIMING } from '../../../src/session/session';
import { useBench } from '../servoid/bench';
import type { Link } from '../servoid/board';

interface CalView {
  state: CalibrationState;
  saved: number;
  ignorePoses: number;
  imuChecked: boolean;
  jointsChecked: boolean;
  allChecked: boolean;
}

const INITIAL: CalView = { state: INITIAL_CALIBRATION, saved: 0, ignorePoses: 0, imuChecked: false, jointsChecked: false, allChecked: false };
export const useCal = create<CalView>(() => INITIAL);

let active: { link: Link; flow: CalibrationFlow; unsubscribe: () => void } | undefined;

// 换板或拔线时，旧板的采样结果和完成记录不能算在新板上。
useBench.subscribe((state, previous) => {
  if (state.link === previous.link) return;
  active?.flow.dispose();
  active?.unsubscribe();
  active = undefined;
  useCal.setState(INITIAL);
});

export function calibrationFor(link: Link): CalibrationFlow {
  if (active?.link === link) return active.flow;
  if (useBench.getState().link !== link) throw new Error('主控板已断开');
  const flow = new CalibrationFlow({
    ask: async (payload) => decodeCalibrate(await link.request(Op.CALIBRATE, payload, { extraMs: 500 })),
    jointTableChanged: async () => {},
    pollEveryMs: PORT_TIMING.usb.pollEveryMs,
  });
  const unsubscribe = flow.store.subscribe((state) => useCal.setState({ state }));
  active = { link, flow, unsubscribe };
  void flow.start();
  return flow;
}

export async function saveCalibration(link: Link, kinds: number): Promise<void> {
  const flow = calibrationFor(link);
  await flow.save(kinds);
  if (active?.flow === flow && flow.store.getState().message?.key === 'cal.save.done') {
    useCal.setState((view) => ({ saved: view.saved | kinds }));
  }
}

export function calProgress(view: CalView = useCal.getState()) {
  const header = view.state.latest?.header;
  return {
    preview: header?.preview_kinds ?? 0, poses: (header?.imu_poses ?? 0) & ~view.ignorePoses, saved: view.saved,
    checked: view.imuChecked, jointsChecked: view.jointsChecked, allChecked: view.allChecked,
  };
}

export function startImuSample(link: Link, step: 'level' | 'nose'): Promise<void> {
  useCal.setState((view) => ({ ignorePoses: view.ignorePoses & ~(step === 'level' ? 1 : 2) }));
  return calibrationFor(link).startImu(step);
}

export async function redoImu(link: Link): Promise<void> {
  useCal.setState((view) => ({ ignorePoses: 3, saved: view.saved & ~CalKind.IMU, imuChecked: false, allChecked: false }));
  await calibrationFor(link).cancel();
}

export function redoJoints(): void {
  useCal.setState((view) => ({ saved: view.saved & ~CalKind.JOINTS, jointsChecked: false, allChecked: false }));
}
