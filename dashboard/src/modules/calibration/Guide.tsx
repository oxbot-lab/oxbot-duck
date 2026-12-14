// 引导标定：顶上从左到右连着的四步（安装支架、标定舵机、标定 IMU、测试结果），一步一步做；
// 左边的三维模型演示每一步怎么摆，最后一步模型跟着真机动。采样和计算都在板子上，流程在 flow.ts，进度在 store.ts，判断在 logic.ts。

import type { ReactNode, RefObject } from 'react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { rawToDeg } from '../../protocol/calibration';
import { JOINTS } from '../../protocol/joints';
import { useDuckState, useServices, useSession } from '../../services';
import { useActionBlocker } from '../../services/facts';
import type { ServoSetupKey } from '../servoSetup';
import { centerWholeDuck, putDemoDuckOnBus, servoSetupRule } from '../servoSetup';
import type { GuideStage, GuideStep, LiveSample, LiveView } from './logic';
import { demoMotion, demoMotionSeconds, firstOpenStage, GUIDE_STAGES, imuFailure, LiveTracker, mountEulerDeg, stageStatus, stepStatus } from './logic';
import { ProgressState } from '../../protocol/progress';
import { CalKind, SampleKind } from './protocol';
import type { CalibrationView } from './queries';
import type { LivePose, SceneMode } from './scene';
import type { GuideState, GuideTarget } from './store';
import { markBracketed, markChecked, movedIds, redoImu, redoZero, setZeroHere, startImuStep, useGuide, viewOf } from './store';
import type { CalibrationKey } from './strings';

const RobotStage = lazy(() => import('./RobotStage').then((m) => ({ default: m.RobotStage })));

const useCalT = () => useT<CalibrationKey>('calibration');

const JOINT_IDS = JOINTS.map((j) => j.id);

interface StepProps {
  cal: CalibrationView;
  guide: GuideState;
  target: GuideTarget | null;
  disabled: boolean;
}

function Items({ keys }: { keys: CalibrationKey[] }) {
  const { t } = useCalT();
  return (
    <ol className="guide-items">
      {keys.map((key) => (
        <li key={key}>{t(key)}</li>
      ))}
    </ol>
  );
}

function Sampling({ cal, kind }: { cal: CalibrationView; kind: number }) {
  const { t } = useCalT();
  const h = cal.latest?.header;
  if (!h || h.progress.which !== kind || h.progress.state !== ProgressState.RUNNING) {
    return null;
  }
  const { done, total } = h.progress;
  const pct = total ? (100 * done) / total : 0;
  return (
    <div role="status">
      <div className="progress">
        <i style={{ width: `${pct}%` }} />
      </div>
      <p className="sub">{t('cal.sampling', { elapsed: (done / 1000).toFixed(1), total: (total / 1000).toFixed(1) })}</p>
    </div>
  );
}

function ZeroStep({ cal, guide, target, disabled }: StepProps) {
  const { t } = useCalT();
  const setup = useT<ServoSetupKey>('servoSetup');
  const { session } = useSession();
  const simulated = useDuckState((s) => s.simulated);
  // 回中要改舵机的位置偏移：这次连接做不了（固件不让、正在上力）就只采样、保存
  const canCenter = useActionBlocker(servoSetupRule) === null && session !== null;
  const { phase, progress, note, done } = guide.zero;
  const busy = phase !== 'idle';
  const h = cal.latest?.header;
  const failed = !busy && h?.progress.which === SampleKind.JOINTS && h.progress.state === ProgressState.FAILED;
  const moved = failed && cal.flow ? movedIds(cal.flow) : [];
  const line: Record<typeof phase, string | null> = {
    idle: null,
    centering: t('guide.zero.centering', { done: progress?.[0] ?? 0, total: progress?.[1] ?? 0 }),
    writing: t('guide.zero.writing'),
    sampling: t('guide.zero.sampling'),
    saving: t('guide.zero.saving'),
  };
  return (
    <>
      <Items keys={['guide.zero.item1', 'guide.zero.item2']} />
      <p className="sub">{t('guide.zero.note')}</p>
      {!canCenter && !disabled && <p className="banner warn">{t('guide.zero.sampleOnly')}</p>}
      <div className="field-row guide-actions">
        <button
          className="btn btn-primary"
          disabled={disabled || busy || cal.working || !target}
          onClick={() => {
            if (!target) {
              return;
            }
            if (simulated) {
              putDemoDuckOnBus();
            }
            void setZeroHere(target, canCenter && session ? (onProgress) => centerWholeDuck(session, onProgress) : null);
          }}
        >
          {busy && <span className="spinner" />}
          {done ? t('guide.zero.again') : t('guide.zero.action')}
        </button>
      </div>
      {line[phase] && (
        <p className="sub" role="status">
          {line[phase]}
        </p>
      )}
      <Sampling cal={cal} kind={SampleKind.JOINTS} />
      {note && (
        <p className={`banner ${note.tone}`} role="alert">
          {setup.t(note.key as ServoSetupKey, note.reason ? { reason: setup.why(note.reason) } : note.vars)}
        </p>
      )}
      {moved.length > 0 && <p className="banner warn">{t('guide.zero.moved', { ids: moved.join(', ') })}</p>}
      {done && !busy && (
        <p className="banner ok" role="status">
          {t('guide.zero.done')}
        </p>
      )}
    </>
  );
}

function Failure({ cal, which, hidden }: { cal: CalibrationView; which: 'level' | 'nose'; hidden: boolean }) {
  const { t } = useCalT();
  const running = cal.latest?.header.progress.state === ProgressState.RUNNING;
  const failure = hidden || running || cal.working ? null : imuFailure(which, cal.report?.report);
  if (!failure) {
    return null;
  }
  return (
    <div className="guide-failure" role="alert">
      <p className="what">
        {t('guide.notAccepted')}
        {t(failure.what.key, failure.what.vars)}
        {failure.tail ? t(failure.tail) : ''}
      </p>
      <p className="head">{t('guide.whatToDo')}</p>
      <ol>
        {failure.fix.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ol>
    </div>
  );
}

function LevelStep({ cal, guide, target, disabled }: StepProps) {
  const { t } = useCalT();
  const h = cal.latest?.header;
  const running = h?.progress.state === ProgressState.RUNNING;
  const ignored = (guide.ignorePoses & 1) !== 0;
  const done = !ignored && ((h?.imu_poses ?? 0) & 1) !== 0;
  return (
    <>
      <Items keys={['guide.level.item1', 'guide.level.item2']} />
      <div className="field-row guide-actions">
        <button className="btn btn-primary" disabled={disabled || running || cal.working || !target} onClick={() => target && void startImuStep(target, 'level')}>
          {done ? t('cal.again') : t('cal.start')}
        </button>
        {running && h?.progress.which === SampleKind.IMU_LEVEL && (
          <button className="btn btn-quiet" onClick={() => void cal.cancel()}>
            {t('cal.cancel')}
          </button>
        )}
      </div>
      <Sampling cal={cal} kind={SampleKind.IMU_LEVEL} />
      <Failure cal={cal} which="level" hidden={ignored} />
      {done && !running && (
        <p className="banner ok" role="status">
          {t('guide.level.done')}
        </p>
      )}
    </>
  );
}

function NoseStep({ cal, guide, target, disabled }: StepProps) {
  const { t } = useCalT();
  const h = cal.latest?.header;
  const running = h?.progress.state === ProgressState.RUNNING;
  const poses = (h?.imu_poses ?? 0) & ~guide.ignorePoses;
  const levelDone = (poses & 1) !== 0;
  const noseDone = (poses & 2) !== 0;
  const report = cal.report?.report;
  const computeFailed = report?.compute_state === 2 && !running;
  const preview = cal.preview?.block && cal.preview.block.kinds & CalKind.IMU ? cal.preview.block : null;
  const ready = noseDone && levelDone && ((h?.preview_kinds ?? 0) & CalKind.IMU) !== 0 && report?.compute_state === 1 && preview !== null;
  const saved = (guide.saved & CalKind.IMU) !== 0;
  // 保存以后预览就清掉了：结果从正在用的那份里读，还能看到刚才算出来的是多少
  const shown = preview ?? (saved ? (cal.active?.block ?? null) : null);
  const [roll, pitch, yaw] = shown ? mountEulerDeg(shown.mount) : [0, 0, 0];
  return (
    <>
      <Items keys={['guide.nose.item1', 'guide.nose.item2']} />
      <p className="banner warn">{t('guide.nose.noHands')}</p>
      {!levelDone && <p className="banner warn">{t('guide.nose.needLevel')}</p>}
      <div className="field-row guide-actions">
        <button className="btn btn-primary" disabled={disabled || running || cal.working || !target || !levelDone} onClick={() => target && void startImuStep(target, 'nose')}>
          {noseDone ? t('cal.again') : t('cal.start')}
        </button>
        {running && h?.progress.which === SampleKind.IMU_NOSE && (
          <button className="btn btn-quiet" onClick={() => void cal.cancel()}>
            {t('cal.cancel')}
          </button>
        )}
        {computeFailed && (
          <button className="btn btn-glass" disabled={disabled || cal.working || !target} onClick={() => target && void startImuStep(target, 'level')}>
            {t('guide.redoLevel')}
          </button>
        )}
      </div>
      <Sampling cal={cal} kind={SampleKind.IMU_NOSE} />
      <Failure cal={cal} which="nose" hidden={(guide.ignorePoses & 2) !== 0} />
      {(ready || (saved && shown !== null && report?.compute_state === 1)) && report && (
        <>
          {/* 两步都采好就自动保存（store.ts 的 startImuStep），这里只把结果给人看 */}
          <p className="guide-result">
            {t('guide.nose.result', { angle: report.nose_angle_deg.toFixed(1), roll: roll.toFixed(1), pitch: pitch.toFixed(1), yaw: yaw.toFixed(1) })}
          </p>
        </>
      )}
      {saved && (
        <p className="banner ok" role="status">
          {t('guide.nose.saved')}
        </p>
      )}
    </>
  );
}

/** 板子的一份 STATUS → 整机检查要的读数 */
function useLiveSamples(onSample: (sample: LiveSample) => void, paused: RefObject<boolean>): void {
  const { duck } = useServices();
  const handler = useRef(onSample);
  useEffect(() => {
    handler.current = onSample;
  });
  // 订阅仓库本身（页面以外的东西），不让每 100 ms 一份的 STATUS 都重画整页
  useEffect(() => {
    const push = () => {
      const { status, calibration } = duck.getState();
      if (!status || paused.current) {
        return;
      }
      const deg: Record<number, number> = {};
      JOINTS.forEach((joint, k) => {
        const cal = calibration?.joints[joint.id];
        const raw = status.position[k];
        if (cal && raw !== undefined) {
          deg[joint.id] = rawToDeg(cal, raw);
        }
      });
      handler.current({
        now_ms: status.now_ms,
        grav: status.imu_valid && status.grav.some((v) => v !== 0) ? status.grav : null,
        gyro_rad: status.gyro_rad,
        deg: Object.keys(deg).length === JOINTS.length ? deg : null,
      });
    };
    push();
    return duck.subscribe(push);
  }, [duck, paused]);
}

function CheckStep({ guide, target, disabled, live, onRedo }: StepProps & { live: RefObject<LivePose | null>; onRedo: (step: GuideStep) => void }) {
  const { t } = useCalT();
  const common = useT();
  const simulated = useDuckState((s) => s.simulated);
  const sessionId = target?.sessionId ?? null;
  const [tracker, setTracker] = useState(() => new LiveTracker(JOINT_IDS));
  const [view, setView] = useState<LiveView | null>(null);
  const [demo, setDemo] = useState(false);
  const paused = useRef(false);

  const feed = (sample: LiveSample) => {
    const next = tracker.feed(sample);
    live.current = { grav: next.grav, yaw: tracker.heading, deg: next.deg };
    setView(next);
    if (next.passed && sessionId !== null) {
      markChecked(sessionId);
    }
  };
  useLiveSamples(feed, paused);

  // 离开这一步：画面不再跟
  useEffect(
    () => () => {
      live.current = null;
    },
    [live],
  );

  // 演示里没有真机：按时间放一段"每个关节转一转、再倾一倾"的读数，放完接着读模拟板子
  useEffect(() => {
    if (!demo) {
      return;
    }
    paused.current = true;
    const began = performance.now();
    const timer = window.setInterval(() => {
      const seconds = (performance.now() - began) / 1000;
      feed(demoMotion(JOINT_IDS, seconds));
      if (seconds > demoMotionSeconds(JOINT_IDS)) {
        setDemo(false);
      }
    }, 50);
    return () => {
      window.clearInterval(timer);
      paused.current = false;
    };
    // feed 每次重画都是新的，只在开始、结束演示时重新起定时器
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demo]);

  const restart = () => {
    setTracker(new LiveTracker(JOINT_IDS));
    setView(null);
  };
  const moved = new Set(view?.moved ?? []);
  const left = JOINT_IDS.filter((id) => !moved.has(id));
  const hint = guide.checked
    ? t('guide.check.passed')
    : left.length
      ? t('guide.check.left', { n: moved.size, left: left.join(', ') })
      : t('guide.check.tilt');
  return (
    <>
      {!guide.checked && <Items keys={['guide.check.item1', 'guide.check.item2']} />}
      {!view && (
        <p className="sub" role="status">
          <span className="spinner" /> {t('guide.check.waiting')}
        </p>
      )}
      {view && !view.deg && !view.grav && <p className="banner error">{t('guide.check.noData')}</p>}
      {view?.tilt && <p className={`guide-tilt${view.tilted ? ' seen' : ''}`}>{t('guide.check.now', view.tilt)}</p>}
      {view?.deg && (
        <ul className="guide-joints">
          {JOINTS.map((joint) => {
            const value = view.deg?.[joint.id];
            return (
              <li key={joint.id} className={moved.has(joint.id) ? 'seen' : ''}>
                <span className="id">{joint.id}</span>
                <span className="name">{common.t(`joint.${joint.name}` as MessageKey)}</span>
                <span className="deg">{value === undefined ? '–' : `${value > 0 ? '+' : ''}${Math.round(value)}°`}</span>
              </li>
            );
          })}
        </ul>
      )}
      {view && (
        <p className={`banner ${guide.checked ? 'ok' : 'job'}`} role="status">
          {hint}
        </p>
      )}
      <p className="sub">{t('guide.check.yaw')}</p>
      <p className="sub">{t('guide.check.wrong')}</p>
      <div className="field-row guide-actions">
        {simulated && (
          <button
            className="btn btn-glass"
            disabled={demo}
            onClick={() => {
              restart();
              setDemo(true);
            }}
          >
            {t('guide.check.demo')}
          </button>
        )}
        <button
          className="btn btn-primary"
          disabled={disabled || !target}
          onClick={() => {
            if (target) {
              redoZero(target.sessionId);
              onRedo('zero');
            }
          }}
        >
          {t('guide.check.redoZero')}
        </button>
        <button
          className="btn btn-primary"
          disabled={disabled || !target}
          onClick={() => {
            if (target) {
              void redoImu(target);
              onRedo('level');
            }
          }}
        >
          {t('guide.check.redoImu')}
        </button>
      </div>
    </>
  );
}

function BracketStage({ onDone }: { onDone: () => void }) {
  const { t } = useCalT();
  return (
    <>
      <Items keys={['guide.bracket.item1', 'guide.bracket.item2', 'guide.bracket.item3']} />
      <p className="sub">{t('guide.bracket.note')}</p>
      <div className="field-row guide-actions">
        <button className="btn btn-primary" onClick={onDone}>
          {t('guide.bracket.done')}
        </button>
      </div>
    </>
  );
}

/** 标定 IMU：放平、低头两小步，上下排着 */
function ImuStage(props: StepProps & { levelDone: boolean }) {
  const { t } = useCalT();
  return (
    <>
      <h3 className="guide-sub">
        {t('guide.step.level')}
        {props.levelDone && <span className="tag ok">{t('guide.status.done')}</span>}
      </h3>
      <LevelStep {...props} />
      <h3 className="guide-sub">{t('guide.step.nose')}</h3>
      <NoseStep {...props} />
    </>
  );
}

export function Guide({ cal, disabled }: { cal: CalibrationView; disabled: boolean }) {
  const { t } = useCalT();
  const { sessionId } = useSession();
  const guide = viewOf(useGuide(), sessionId);
  const target: GuideTarget | null = cal.flow ? { sessionId, flow: cal.flow } : null;
  const header = (cal.latest ?? cal.active)?.header;
  const status = stageStatus(stepStatus(header, guide), guide.bracketed);
  // 用户点开的那一步；没点过就停在第一个还没做的
  const [picked, setPicked] = useState<GuideStage | null>(null);
  const open = picked ?? firstOpenStage(status);
  const at = GUIDE_STAGES.indexOf(open);
  const live = useRef<LivePose | null>(null);
  // 标定 IMU 时画面先演示放平，放平采好了（或者正在采低头）就演示低头
  const levelDone = ((header?.imu_poses ?? 0) & ~guide.ignorePoses & 1) !== 0;
  const nose = levelDone || header?.progress.which === SampleKind.IMU_NOSE;
  const scene: Record<GuideStage, { mode: SceneMode; caption: string | null }> = {
    bracket: { mode: 'zero', caption: null },
    servo: { mode: 'zero', caption: null },
    imu: nose ? { mode: 'nose', caption: t('guide.nose.caption') } : { mode: 'level', caption: t('guide.level.caption') },
    test: { mode: 'live', caption: t('stage.live') },
  };
  const props: StepProps = { cal, guide, target, disabled };
  const redo = (step: GuideStep) => setPicked(step === 'zero' ? 'servo' : 'imu');
  const body: Record<GuideStage, ReactNode> = {
    bracket: (
      <BracketStage
        onDone={() => {
          markBracketed(sessionId);
          setPicked('servo');
        }}
      />
    ),
    servo: <ZeroStep {...props} />,
    imu: <ImuStage {...props} levelDone={levelDone} />,
    test: <CheckStep {...props} live={live} onRedo={redo} />,
  };
  const next = GUIDE_STAGES[at + 1];
  return (
    <>
      <nav className="liquid glass-card" aria-label={t('guide.stages')}>
        <ol className="guide-stepper">
          {GUIDE_STAGES.map((stage, i) => (
            <li key={stage} className={[stage === open ? 'current' : '', status[stage] !== 'todo' ? 'done' : '', i <= at ? 'reached' : ''].join(' ').trim()}>
              <button aria-current={stage === open ? 'step' : undefined} onClick={() => setPicked(stage)}>
                <span className="num">{i + 1}</span>
                <span className="name">{t(`guide.stage.${stage}` as CalibrationKey)}</span>
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <div className="guide">
        <Suspense fallback={<section className="liquid glass-card robot-stage" />}>
          <RobotStage mode={scene[open].mode} live={live} caption={scene[open].caption} />
        </Suspense>
        <section className="liquid glass-card card guide-panel">
          <h2>
            {at + 1}. {t(`guide.stage.${open}` as CalibrationKey)}
          </h2>
          <p className="lead">{t(`guide.status.${status[open]}` as CalibrationKey)}</p>
          {body[open]}
          {next && open !== 'bracket' && status[open] !== 'todo' && (
            <div className="field-row guide-actions">
              <button className="btn btn-glass" onClick={() => setPicked(next)}>
                {t('guide.next')}
              </button>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
