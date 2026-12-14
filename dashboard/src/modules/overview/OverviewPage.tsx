// 概览：机器鸭现在在干什么、为什么停、自检、固件、标定来源、动作模型、连接质量；
// 一个跟着真机动的三维模型，和 15 个关节的角度、限位、舵机读数。只读。
// 状态、关节角度来自核心每 0.1 秒读的 STATUS；负载、电压、温度是这一页自己一直在读的 SERVO_INFO（只在松力时能读）。
// 配置器从不让舵机动：用手扳关节，模型和读数跟着变。

import { Suspense } from 'react';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import type { JointCalibration } from '../../protocol/calibration';
import { rawToDeg } from '../../protocol/calibration';
import type { JointInfo } from '../../protocol/joints';
import { JOINTS } from '../../protocol/joints';
import type { DuckStatus } from '../../protocol/status';
import { useDuckState, useSession } from '../../services';
import { useActionBlocker } from '../../services/facts';
import { RobotStage, useLivePose } from '../calibration';
import type { SlotName } from '../models';
import { ACTION_SLOTS, slotName, SlotState, useModelInfos, WALK_SLOT } from '../models';
import type { BodyPart } from './logic';
import { allSilent, byPart, jointRaw, overLimit, readProblem, shortJointName, summarize } from './logic';
import type { ServoReading } from './protocol';
import { ServoResult } from './protocol';
import { useServoFault, useServoReadings } from './queries';
import { resetCause } from './protocol';
import { servosRule } from './rule';
import type { OverviewKey } from './strings';

const useOverviewT = () => useT<OverviewKey>('overview');

const TILT_LIMIT_DEG = 25;

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

const ymd = (n: number) => (n ? `${String(n).slice(0, 4)}-${String(n).slice(4, 6)}-${String(n).slice(6, 8)}` : '—');

/** 这次开机的原因（INFO 的复位标志；板子重启过、蓝牙没断时会话会重读 INFO）；还没读到时不显示 */
function BootCause() {
  const { t } = useOverviewT();
  const flags = useDuckState((s) => s.info?.reset_flags);
  if (flags === undefined) {
    return null;
  }
  const cause = resetCause(flags);
  const bad = cause === 'watchdog' || cause === 'windowWatchdog' || cause === 'lowPower' || cause === 'power';
  return (
    <p className={`sub${bad ? ' warn-text' : ''}`} title={`0x${flags.toString(16).padStart(2, '0')}`}>
      {t('overview.boot', { cause: t(`reset.${cause}`) })}
    </p>
  );
}

function Hero({ s }: { s: DuckStatus }) {
  const { t, tc } = useOverviewT();
  const tilt = s.tilt_deg;
  return (
    <section className="liquid glass-card hero">
      <div className="grow">
        <p className="state" aria-live="polite">
          {tc('state', s.state, 'state.unknown')}
        </p>
        <p className="hint">{tc('hint', s.state, 'state.unknown')}</p>
        {s.last_stop !== 0 && <p className="sub">{t('overview.lastStop', { reason: tc('stop', s.last_stop, 'stop.unknown') })}</p>}
      </div>
      <div>
        <p className="label">{t('overview.tilt')}</p>
        <p className={`value${tilt !== null && tilt > TILT_LIMIT_DEG ? ' bad' : ''}`}>{tilt === null ? t('overview.noTilt') : `${tilt.toFixed(1)}°`}</p>
        <div className="bar tilt-bar">
          <i style={{ left: 0, width: `${Math.min(100, ((tilt ?? 0) / 45) * 100)}%` }} />
        </div>
        <p className="sub">{t('overview.tiltNote')}</p>
        <p className="sub">{t('overview.uptime', { time: clock(s.now_ms) })}</p>
        <BootCause />
      </div>
    </section>
  );
}

function Cards({ s }: { s: DuckStatus }) {
  const { t, tc } = useOverviewT();
  const port = useDuckState((st) => st.port);
  const simulated = useDuckState((st) => st.simulated);
  // INFO：板上是哪一版固件、哪只机器鸭
  const info = useDuckState((st) => st.info);
  const board = info;
  const stats = useSession().session?.stats;
  // 走路模型的自检误差、指纹、权重格式和主频在 DEBUG 里：连上、板子重启、走路模型换了时会话重读
  const debug = useDuckState((st) => st.debug);
  const calibration = useDuckState((st) => st.calibration);
  // 模型都放在片外 Flash 里（走路在位置 0），状态在 STATUS 里，叫什么看各个位置装着什么
  const infos = useModelInfos().data?.infos;
  const nameText = (name: SlotName) =>
    name.kind === 'action' ? t(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : t('overview.slot', { n: name.slot });
  return (
    <div className="grid grid-3">
      <section className="liquid glass-card card">
        <p className="label">{t('overview.remote')}</p>
        <p className="value">
          {s.rc_valid ? t('overview.remoteOn', { ch5: t(s.switch_on ? 'switch.on' : 'switch.off') }) : t('overview.remoteNone')}
        </p>
        {s.rc_age_ms !== null && <p className="sub">{t('overview.remoteAge', { n: s.rc_age_ms })}</p>}
      </section>
      <section className="liquid glass-card card">
        <p className="label">{t('overview.selftest')}</p>
        <p className={`value ${s.ready ? 'ok' : 'bad'}`}>{t(s.ready ? 'overview.selftestOk' : 'selftest.bad')}</p>
        {debug && <p className="sub">{debug.selftest_error.toExponential(1)} rad</p>}
      </section>
      <section className="liquid glass-card card">
        <p className="label">{t('overview.firmware')}</p>
        <p className="value">{board ? `${board.firmware}${board.commit ? ` (${board.commit.slice(0, 7)})` : ''}` : '—'}</p>
        {debug && (
          <p className="sub">
            {tc('weights', debug.weights, 'state.unknown')} · {debug.cpu_mhz} MHz · {debug.model_sha}
          </p>
        )}
        {board && (
          <p className="sub">
            {board.board} · {t('overview.serial', { tail: board.serial.slice(-8) })}
          </p>
        )}
      </section>
      <section className="liquid glass-card card">
        <p className="label">{t('overview.calibration')}</p>
        <p className={`value${s.calibration_problem ? ' warn' : ''}`}>
          {s.stored_calibration ? t('overview.calStored') : t('overview.calCompiled', { date: ymd(Number(calibration?.calibrated_on ?? 0)) })}
        </p>
        {s.calibration_problem && <p className="sub">{t('overview.calProblem')}</p>}
      </section>
      <section className="liquid glass-card card">
        <p className="label">{t('overview.actions')}</p>
        <dl className="kv">
          {[WALK_SLOT, ...ACTION_SLOTS.filter((slot) => s.model_status[slot] !== 0 || infos?.[slot]?.slot_state === SlotState.HAS_MODEL)].map((slot) => [
            <dt key={`${slot}-name`}>{slot === WALK_SLOT ? t('action.walk' as MessageKey) : nameText(slotName(infos?.[slot], slot))}</dt>,
            <dd key={`${slot}-state`}>{tc('model', s.model_status[slot] ?? 0, 'state.unknown')}</dd>,
          ])}
        </dl>
      </section>
      <section className="liquid glass-card card">
        <p className="label">{t('overview.link')}</p>
        <p className="value">
          {t('overview.linkText', {
            port: `${simulated ? `${t('port.demo')} · ` : ''}${port ? t(`port.${port}`) : ''}`,
            rtt: stats?.lastRttMs != null ? Math.round(stats.lastRttMs) : '—',
          })}
        </p>
        {stats && (
          <p className="sub">
            {t('overview.linkStats', { requests: stats.requests, timeouts: stats.timeouts, crc: stats.crcErrors })}
          </p>
        )}
      </section>
    </div>
  );
}

/** 位置在限位（标定窗口）里的哪儿：窗口画成整条，零点画一条竖线；超出去的整条变色 */
function WindowBar({ cal, position }: { cal: JointCalibration; position: number }) {
  const lo = cal.goal_min_raw;
  const hi = cal.goal_max_raw;
  const span = Math.max(1, hi - lo);
  const at = (v: number) => Math.max(0, Math.min(100, ((v - lo) / span) * 100));
  return (
    <span className={`window-bar${position < lo || position > hi ? ' outside' : ''}`} title={`${lo}..${hi}`}>
      <span className="zero" style={{ left: `${at(cal.zero_raw)}%` }} />
      <span className="pos" style={{ left: `${at(position)}%` }} />
    </span>
  );
}

/** 舵机读数的总况，一行：回应几个、电压范围、最高温度 */
function ServoSummary({ rows }: { rows: ServoReading[] }) {
  const { t } = useOverviewT();
  const sum = summarize(rows);
  if (!sum) {
    return null;
  }
  return (
    <div className="servo-summary">
      <span>
        {t('servos.answered')} <strong className={sum.answered < sum.total ? 'warn-text' : ''}>{sum.answered} / {sum.total}</strong>
      </span>
      <span>
        {t('servos.voltage')} <strong>{sum.voltMin.toFixed(1)}–{sum.voltMax.toFixed(1)} V</strong>
      </span>
      <span>
        {t('servos.hottest')} <strong>{sum.hottest} °C</strong>
      </span>
      {sum.alarms > 0 && <span className="warn-text">{t('servos.alarms', { n: sum.alarms })}</span>}
    </div>
  );
}

interface JointRow {
  joint: JointInfo;
  reading: ServoReading | undefined;
  cal: JointCalibration | undefined;
  raw: number | null;
  over: boolean;
}

/** 一个关节：编号、名字、角度；下面是在限位里的位置；再下面是负载、电压、温度 */
function JointTile({ row }: { row: JointRow }) {
  const { t, tc } = useOverviewT();
  const { joint, reading, cal, raw, over } = row;
  const ok = reading?.result === ServoResult.OK;
  // 读舵机读了、但这一个没读到：标出来是没回应还是总线错误
  const failed = reading !== undefined && !ok;
  const short = shortJointName(joint.name);
  return (
    <li className={`joint-tile${over ? ' over' : raw === null ? ' dim' : ''}`}>
      <div className="joint-line">
        <span className="joint-id">{joint.id}</span>
        <span className="joint-name">{short === joint.name ? t(`joint.${joint.name}` as MessageKey) : t(`jointShort.${short}` as OverviewKey)}</span>
        <span className="joint-angle" title={t('servos.angle')}>
          {raw === null ? '—' : cal ? `${rawToDeg(cal, raw).toFixed(1)}°` : raw}
        </span>
      </div>
      <div className="joint-line">
        {raw !== null && cal ? <WindowBar cal={cal} position={raw} /> : <span className="window-bar empty" />}
        {over && <span className="tag bad">{t('servos.overLimit')}</span>}
      </div>
      <div className="joint-line joint-stats">
        {ok ? (
          <>
            <span>
              {t('servos.load')} {reading.load_percent!.toFixed(0)}%
            </span>
            <span>{reading.voltage_v!.toFixed(1)} V</span>
            <span>{reading.temperature_c} °C</span>
            {/* 舵机的状态字节不是 0：页面上只说报警，字节放在 title 里 */}
            {reading.status !== 0 && (
              <span className="tag warn" title={`${t('servos.status')} 0x${reading.status!.toString(16).padStart(2, '0')}`}>
                {t('servos.alarm')}
              </span>
            )}
          </>
        ) : failed ? (
          <span className="tag bad">{tc('servoResult', reading.result, 'state.unknown')}</span>
        ) : (
          <span>—</span>
        )}
      </div>
    </li>
  );
}

/** 一部分（左腿、右腿、头）一个框：标题上写编号范围，有超限、没回应的写个数 */
function PartBox({ part, rows }: { part: BodyPart; rows: JointRow[] }) {
  const { t } = useOverviewT();
  const ids = rows.map((row) => row.joint.id);
  const outsideN = rows.filter((row) => row.over).length;
  const silentN = rows.filter((row) => row.reading !== undefined && row.reading.result !== ServoResult.OK).length;
  return (
    <section className={`liquid glass-card card joint-part box-${part}`} aria-label={t(`part.${part}`)}>
      <div className="part-head">
        <h2>{t(`part.${part}`)}</h2>
        {ids.length > 0 && <span className="part-ids">{t('part.ids', { from: Math.min(...ids), to: Math.max(...ids) })}</span>}
        {outsideN > 0 && <span className="tag bad">{t('part.over', { n: outsideN })}</span>}
        {silentN > 0 && <span className="tag warn">{t('part.silent', { n: silentN })}</span>}
      </div>
      <ul className="joint-tiles">
        {rows.map((row) => (
          <JointTile key={row.joint.id} row={row} />
        ))}
      </ul>
    </section>
  );
}

/**
 * 十五个关节分成三个框，围着跟着真机动的三维模型：头在上面；模型面朝用户，右腿的框在模型左边、左腿的在右边，和模型对着。
 * 每个关节有角度、在限位里的位置、超没超限位，和舵机的负载、电压、温度。
 */
function Live({ s }: { s: DuckStatus }) {
  const { t, lang, noteVars } = useOverviewT();
  const pose = useLivePose();
  const calibration = useDuckState((st) => st.calibration);
  const blocker = useActionBlocker(servosRule);
  const servos = useServoReadings(blocker === null);
  // 不能读的时候（上着力）上一次读到的不再算数：负载、温度早就变了
  const readings = blocker === null ? (servos.data ?? null) : null;
  const problem = blocker === null ? readProblem(servos.error, servos.isFetching) : null;
  const rows: JointRow[] = JOINTS.map((joint, k) => {
    const reading = readings?.find((r) => r.id === joint.id);
    const cal = calibration?.joints[joint.id];
    const raw = jointRaw(s.position[k], reading);
    return { joint, reading, cal, raw, over: overLimit(raw, cal) };
  });
  const over = rows.filter((row) => row.over);
  const parts = byPart(rows);
  const box = (part: BodyPart) => <PartBox part={part} rows={parts.find((p) => p.part === part)?.rows ?? []} />;
  return (
    <div className="overview-live" aria-label={t('overview.joints')}>
      {over.length > 0 && (
        <p className="banner error" role="alert">
          {t('servos.overLimitList', { n: over.length, names: over.map((row) => t(`joint.${row.joint.name}` as MessageKey)).join(lang === 'zh' ? '、' : ', ') })}
        </p>
      )}
      {blocker === 'notLimp' && <p className="banner warn">{t('servos.limpOnly')}</p>}
      {problem && <p className="banner error">{t(problem.key, noteVars(problem))}</p>}
      {allSilent(readings) && <p className="banner warn">{t('servos.allSilent')}</p>}
      <div className="joints-head">
        <p className="lead">{calibration ? t('servos.calNote') : t('joints.noCalibration')}</p>
        {readings && <ServoSummary rows={readings} />}
      </div>
      <div className="joints-layout">
        {box('head')}
        {box('rightLeg')}
        <Suspense fallback={<section className="liquid glass-card robot-stage" />}>
          <RobotStage mode="live" live={pose} caption={t('stage.note')} label={t('stage.title')} />
        </Suspense>
        {box('leftLeg')}
      </div>
    </div>
  );
}

// 电池电压在 STATUS 里（偏移 100），就是欠压保护看的那个数；最近一次读不到舵机时的电池在 BUS_DIAGNOSTICS 的末尾
function PowerCard({ s }: { s: DuckStatus }) {
  const { t } = useOverviewT();
  const { data: fault } = useServoFault();
  const volts = (mv: number | null) => mv === null ? '—' : `${(mv / 1000).toFixed(2)} V`;
  return <section className="liquid glass-card card">
    <h2>{t('power.title')}</h2>
    <dl className="kv">
      <dt>{t('power.board')}</dt><dd>{volts(s.battery_mv)}</dd>
      {fault && <>
        <dt>{t('power.fault', { time: clock(fault.at_ms) })}</dt><dd>{volts(fault.battery_mv)}</dd>
        <dt>{t('power.faultLow')}</dt><dd>{volts(fault.lowest_mv_256ms_before)}</dd>
      </>}
    </dl>
  </section>;
}

// 先是状态和几张要紧的卡（遥控器、自检、固件、标定、模型、连接），再是关节和三维模型，最后是供电
export function OverviewPage() {
  const { t } = useOverviewT();
  const status = useDuckState((s) => s.status);
  if (!status) {
    return <p className="empty">{t('loading')}</p>;
  }
  return (
    <div className="grid">
      <Hero s={status} />
      <Cards s={status} />
      <Live s={status} />
      <PowerCard s={status} />
    </div>
  );
}
