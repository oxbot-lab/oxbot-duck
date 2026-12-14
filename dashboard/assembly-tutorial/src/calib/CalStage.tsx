import { useEffect, useState } from 'react';
import { whyText } from '../../../src/i18n';
import { imuFailure, mountEulerDeg } from '../../../src/modules/calibration/logic';
import { CalKind, JointFlag, RefPose, SampleKind } from '../../../src/modules/calibration/protocol';
import { ProgressState } from '../../../src/protocol/progress';
import { strings as calibrationStrings, type CalibrationKey } from '../../../src/modules/calibration/strings';
import { ServoBus, ServoSetup, SetupError } from '../../../src/modules/servoSetup/flow';
import { DUCK_IDS } from '../../../src/modules/servoSetup/protocol';
import { strings as setupStrings } from '../../../src/modules/servoSetup/strings';
import { ReplyError } from '../../../src/protocol/errors';
import { Why } from '../../../src/protocol/commands';
import type { HandsOnStage, Lang } from '../data/types';
import { useBench } from '../servoid/bench';
import { calibrationFor, saveCalibration, startImuSample, useCal } from './session';
import { LiveCheck } from './LiveCheck';
import { cs } from './strings';

function fill(value: string, vars: Record<string, string | number> = {}): string {
  return value.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key] ?? ''));
}

export function CalStage({ stage, lang }: { stage: HandsOnStage; lang: Lang }) {
  const link = useBench((b) => b.link);
  const benchBusy = useBench((b) => b.busy !== null);
  const { state, saved } = useCal();
  const [centering, setCentering] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (link) calibrationFor(link); }, [link]);
  if (stage.kind === 'imuLive' || stage.kind === 'jointLive' || stage.kind === 'allLive') return <LiveCheck key={stage.id} stage={stage} lang={lang} />;
  if (!link) return null;

  const message = state.message;
  const header = state.latest?.header;
  const report = state.report?.report;
  const sampling = header?.progress.state === ProgressState.RUNNING;
  const busy = !state.active || state.working || sampling || benchBusy;
  const describe = (key: CalibrationKey, vars?: Record<string, string | number>) => fill(calibrationStrings[lang][key], vars);

  const setZero = async () => {
    if (busy || useBench.getState().busy) return;
    // 设零点会跨过采样和保存两个教程步骤，其间禁止再次写入或扫描舵机。
    useBench.setState({ busy: true });
    setError(null);
    setCentering({ done: 0, total: 0 });
    try {
      const setup = new ServoSetup(new ServoBus(link));
      const rows = await setup.centerDuck(DUCK_IDS, (done, total) => setCentering({ done, total }));
      const unsettled = rows.filter((row) => !row.settled);
      if (unsettled.length) {
        setError(fill(setupStrings[lang]['duck.unsettled'], { ids: unsettled.map((r) => r.id).join('、') }));
        return;
      }
      if (useBench.getState().link !== link) return;
      const flow = calibrationFor(link);
      await flow.startJoints(0x7fff, RefPose.MODEL_ZERO);
      await flow.sampling();
      const current = flow.store.getState();
      const h = current.latest?.header;
      if (useBench.getState().link === link && !current.message && h?.progress.which === SampleKind.JOINTS && h.progress.state === ProgressState.DONE && (h.preview_kinds & CalKind.JOINTS)) {
        await saveCalibration(link, CalKind.JOINTS);
      }
    } catch (cause) {
      setError(cause instanceof SetupError ? fill(setupStrings[lang][`problem.${cause.problem}`], cause.vars)
        : cause instanceof ReplyError ? whyText(lang, cause.status, cause.why) : String(cause));
    } finally {
      if (useBench.getState().link === link) useBench.setState({ busy: null });
      setCentering(null);
    }
  };
  const nose = stage.imuStep === 'nose';
  const failure = stage.kind === 'calImu' && !sampling && !state.working ? imuFailure(nose ? 'nose' : 'level', report) : null;
  const ready = (stage.kinds ?? 0) & (header?.preview_kinds ?? 0);
  const mount = state.preview?.block ? mountEulerDeg(state.preview.block.mount) : null;
  return (
    <>
      {stage.items && <ol className="bench-items">{stage.items.map((item, i) => <li key={i}>{item[lang]}</li>)}</ol>}
      {!state.active && !message && <p className="bench-waiting">{cs('reading', lang)}</p>}
      {centering && <p className="bench-waiting">{cs('zeroing', lang, { n: centering.done, total: centering.total || '…' })}</p>}
      {sampling && <p className="bench-waiting">{cs('sampling', lang, { elapsed: (header.progress.done / 1000).toFixed(0), total: header.progress.total / 1000 })}</p>}
      {stage.kind === 'calJoints' && <div className="bench-actions"><button type="button" className="bench-button" disabled={busy} onClick={() => void setZero()}>{cs('setZero', lang)}</button></div>}
      {error && <p className="servo-tool-note is-error" role="alert">{cs('centreFailed', lang, { error })}</p>}
      {stage.kind === 'calImu' && (
        <div className="bench-actions">
          <button type="button" className="bench-button" disabled={busy} onClick={() => void startImuSample(link, nose ? 'nose' : 'level')}>{cs(failure ? 'again' : 'start', lang)}</button>
          {sampling && <button type="button" className="bench-button is-quiet" onClick={() => void calibrationFor(link).cancel()}>{cs('cancel', lang)}</button>}
          {nose && report?.compute_state === 2 && <button type="button" className="bench-button is-quiet" disabled={busy} onClick={() => void startImuSample(link, 'level')}>{cs('redoLevel', lang)}</button>}
        </div>
      )}
      {failure && <div className="cal-failure" role="alert">
        <p className="cal-failure-what">{cs('notAccepted', lang)}{describe(failure.what.key, failure.what.vars)}{failure.tail && describe(failure.tail)}</p>
        <p className="cal-failure-head">{cs('whatToDo', lang)}</p>
        <ol>{failure.fix.map((key) => <li key={key}>{describe(key)}</li>)}</ol>
      </div>}
      {stage.kind === 'calSave' && <>
        {stage.kinds === CalKind.JOINTS && ready > 0 && <table className="cal-table">
          <thead><tr>{['colJoint', 'colOld', 'colNew', 'colChange'].map((key) => <th key={key}>{cs(key, lang)}</th>)}</tr></thead>
          <tbody>{state.preview?.block?.joints.map((joint, k) => {
            const old = state.active?.block?.joints[k]?.zero;
            const flagged = (report?.joints[k]?.flags ?? 0) & (JointFlag.MOVED | JointFlag.ZERO_OUT_OF_RANGE | JointFlag.BAD_WINDOW);
            return <tr key={joint.id} className={flagged ? 'is-bad' : ''}><td>{joint.id}</td><td>{old ?? '–'}</td><td>{joint.zero}</td><td>{old === undefined ? '–' : ((joint.zero - old) * 360 / 4095).toFixed(1) + '°'}</td></tr>;
          })}</tbody>
        </table>}
        {stage.kinds === CalKind.IMU && report && <p className="bench-hint">{cs('noseReady', lang, { angle: report.nose_angle_deg.toFixed(1) })} {mount && cs('mount', lang, { roll: mount[0].toFixed(1), pitch: mount[1].toFixed(1), yaw: mount[2].toFixed(1) })}</p>}
        <div className="bench-actions">
          <button type="button" className="bench-button" disabled={busy || !ready || ready !== stage.kinds || (saved & ready) === ready} onClick={() => void saveCalibration(link, ready)}>{cs('save', lang)}</button>
        </div>
      </>}
      {message && !(failure && message.key === 'cal.failed') && <p className={`servo-tool-note is-${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>
        {describe(message.key, { ...message.vars, reason: message.reason ? whyText(lang, message.reason.status, message.reason.why) : '' })}
        {message.reason?.why === Why.WALKING && <button type="button" className="bench-button is-quiet" onClick={() => void link.stop().catch((e: unknown) => setError(String(e)))}>{cs('limp', lang)}</button>}
      </p>}
    </>
  );
}
