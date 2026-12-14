// 标定后用手活动关节和机身，画面跟随实际读数；整机检查需要十五颗关节都动过、机身也倾斜过。
import { useEffect, useState } from 'react';
import type { HandsOnStage, Lang } from '../data/types';
import { Op } from '../../../src/protocol/commands';
import { decodeStatus } from '../../../src/protocol/status';
import { JOINTS } from '../../../src/protocol/joints';
import { translate } from '../../../src/i18n';
import type { MessageKey } from '../../../src/i18n';
import { demoMotion, demoMotionSeconds, LEVEL_DEG, LiveTracker, tiltOf, type LiveView } from '../../../src/modules/calibration/logic';
import { jointDeg } from '../../../src/modules/calibration/protocol';
import { useBench } from '../servoid/bench';
import { DemoLink } from '../servoid/demo';
import { usePlayer } from '../store';
import { liveImu } from './live';
import { redoImu, redoJoints, useCal } from './session';
import { cs } from './strings';

const IDS = JOINTS.map((joint) => joint.id);

export function LiveCheck({ stage, lang }: { stage: HandsOnStage; lang: Lang }) {
  const kind = stage.kind;
  const link = useBench((b) => b.link);
  const checked = useCal((c) => (kind === 'imuLive' ? c.imuChecked : kind === 'jointLive' ? c.jointsChecked : c.allChecked));
  const [view, setView] = useState<LiveView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const wantsJoints = kind !== 'imuLive';
  const wantsImu = kind !== 'jointLive';

  useEffect(() => {
    if (!link) return;
    const tracker = new LiveTracker(IDS);
    const started = performance.now();
    let alive = true;
    let misses = 0;
    let timer: number;
    let passed = false;

    const read = async () => {
      try {
        const status = decodeStatus(await link.request(Op.STATUS, undefined, { timeoutMs: 600 }));
        if (!alive) return;
        const deg: Record<number, number> = {};
        const joints = useCal.getState().state.active?.block?.joints ?? [];
        for (const [i, joint] of joints.entries()) {
          const raw = status.position[i];
          if (raw !== undefined && raw !== 0) deg[joint.id] = jointDeg(joint, raw);
        }
        const sample = link instanceof DemoLink
          ? demoMotion(IDS, ((performance.now() - started) / 1000) % demoMotionSeconds(IDS))
          : { now_ms: status.now_ms, grav: status.imu_valid ? status.grav : null, gyro_rad: status.gyro_rad, deg };
        if (!wantsJoints) sample.deg = null;
        if (!wantsImu) sample.grav = null;
        const next = tracker.feed(sample);
        const ok = (!wantsJoints || Object.keys(next.deg ?? {}).length === IDS.length) && (!wantsImu || next.grav);
        if (ok) {
          misses = 0;
          setUnavailable(false);
          setView(next);
          Object.assign(liveImu, { at: performance.now(), grav: next.grav, joints: next.deg, yaw: tracker.heading });
          const finished = kind === 'jointLive' ? next.moved.length > 0
            : kind === 'imuLive' ? next.tilted && next.grav && tiltOf(next.grav).tilt < LEVEL_DEG : next.passed;
          if (finished && !passed) {
            passed = true;
            useCal.setState(kind === 'imuLive' ? { imuChecked: true } : kind === 'jointLive' ? { jointsChecked: true } : { allChecked: true });
          }
        } else if (++misses >= 12) setUnavailable(true);
      } catch {
        if (alive && ++misses >= 12) setUnavailable(true);
      }
      if (alive) timer = window.setTimeout(() => void read(), 100);
    };
    void read();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      Object.assign(liveImu, { at: 0, grav: null, joints: null, yaw: 0 });
    };
  }, [link, kind, wantsImu, wantsJoints]);

  // 检查通过后让模型正对操作者；本次访问中再次打开该步骤时也使用正面视角。
  useEffect(() => {
    if (!checked || !link) return;
    usePlayer.getState().set({ userCamera: false, faceUser: true });
  }, [checked, link]);

  if (!link) return null;
  const player = usePlayer.getState();
  const again = {
    imu: async () => { await redoImu(link); player.redoHandsOn('cal-imu'); },
    joints: () => { redoJoints(); player.redoHandsOn('cal-zero'); },
  };
  const { tilt = null, deg: angles = null, moved = [], tilted = false } = view ?? {};
  const state = unavailable ? 'none' : view ? 'ok' : 'wait';
  const hint = checked ? 'liveDone'
    : kind === 'imuLive' ? (tilted ? 'liveBack' : 'liveMove')
    : kind === 'jointLive' ? 'jointMove'
    : 'allMove';
  return (
    <>
      {!checked && stage.items && <ol className="bench-items">{stage.items.map((item, i) => <li key={i}>{item[lang]}</li>)}</ol>}
      {state === 'wait' && <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{cs('liveWait', lang)}</p>}
      {state === 'none' && <p className="servo-tool-note is-error" role="alert">{cs(wantsJoints ? 'liveNoneJoints' : 'liveNone', lang)}</p>}
      {state === 'ok' && (
        <>
          {wantsImu && tilt && <p className={`bench-success${kind === 'allLive' && !tilted ? ' is-pending' : ''}`} role="status">{cs('liveNow', lang, tilt)}</p>}
          {wantsJoints && (
            <ul className="live-joints" aria-label={cs('liveJoints', lang)}>
              {JOINTS.map((joint) => (
                <li key={joint.id} className={moved.includes(joint.id) ? 'is-seen' : ''}>
                  <span className="live-joint-id">{joint.id}</span><span className="live-joint-name">{translate(lang, `joint.${joint.name}` as MessageKey)}</span>
                  <span className="live-joint-deg">{angles?.[joint.id] === undefined ? '–' : `${angles[joint.id]! > 0 ? '+' : ''}${Math.round(angles[joint.id]!)}°`}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="bench-hint">{cs(hint, lang, { n: moved.length, left: JOINTS.filter((j) => !moved.includes(j.id)).map((j) => j.id).join('、') })}</p>
        </>
      )}
      {wantsImu && <p className="bench-hint">{cs('liveYaw', lang)}</p>}
      <div className="bench-reconnect">
        <p className="servo-tool-note is-warn">{cs(kind === 'imuLive' ? 'liveWrong' : kind === 'jointLive' ? 'jointWrong' : 'allWrong', lang)}</p>
        <div className="bench-actions">
          {wantsJoints && <button type="button" className="bench-button is-quiet" onClick={again.joints}>{cs('redoJoints', lang)}</button>}
          {wantsImu && <button type="button" className="bench-button is-quiet" onClick={() => void again.imu()}>{cs('redoImu', lang)}</button>}
        </div>
      </div>
    </>
  );
}
