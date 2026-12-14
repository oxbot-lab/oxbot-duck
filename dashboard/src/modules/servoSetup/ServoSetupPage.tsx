// 舵机设置：扫描舵机口上接的舵机，只接了一颗时可以回中（写位置偏移）、改编号。代替 URT-2 + servo_configurator。
// 全身 15 颗一起回中在标定页的"把现在的位置设为零点"里（本模块 index.ts 的 centerWholeDuck），回中完接着重标关节零点。
// 状态和动作都在 store.ts：这里只显示，按钮调 store 的动作。页面自己只留"新编号"输入框的值，离开就不留。

import { useEffect, useMemo, useState } from 'react';
import type { MessageKey } from '../../i18n';
import { translateIn, useT } from '../../i18n';
import { jointById } from '../../protocol/joints';
import { useDuckState, useSession } from '../../services';
import { useBoardBusy } from '../../services/board';
import { useActionBlocker } from '../../services/facts';
import { ServoBus, ServoSetup } from './flow';
import { CENTER, DUCK_IDS } from './protocol';
import { servoSetupRule } from './rule';
import type { DemoBusKind } from './sim';
import { currentDemoBus, demoServos } from './sim';
import { centerServo, changeServoId, clearResults, derive, leavePage, scanServos, useServoSetup, viewOf } from './store';
import type { SetupTarget } from './store';
import type { ServoSetupKey } from './strings';

export function ServoSetupPage() {
  const { t, lang, noteVars } = useT<ServoSetupKey>('servoSetup');
  const ruleBlocker = useActionBlocker(servoSetupRule);
  // 别的页正在用板子做长任务（更新固件、装模型……）：按钮也灰掉
  const otherJob = useBoardBusy('servoSetup');
  const blocker = ruleBlocker ?? (otherJob ? 'board' : null);
  const simulated = useDuckState((s) => s.simulated);
  const { session, sessionId } = useSession();
  const setup = useMemo(() => (session ? new ServoSetup(new ServoBus(session)) : null), [session]);
  const state = viewOf(useServoSetup(), sessionId);
  const { found, details, note } = state;
  const { single } = derive(state);
  const job = state.running?.job ?? null;
  const progress = state.running?.progress ?? null;
  const [target, setTarget] = useState<number>(DUCK_IDS[0]!);

  // 离开：停下扫描，扫描结果和提示不留
  useEffect(() => leavePage, []);

  // 结果写在点的那个按钮所在的卡片里（扫描、设中位、改编号）；那张卡没了（扫描没找到舵机）就写在扫描卡里
  const [noteAt, setNoteAt] = useState<'scan' | 'center' | 'id'>('scan');
  const act = (at: typeof noteAt, action: (link: SetupTarget) => Promise<void>) => () => {
    if (setup) {
      setNoteAt(at);
      void action({ setup, sessionId });
    }
  };
  const noteIn = (where: typeof noteAt) =>
    note && (noteAt === where || (where === 'scan' && !single)) ? (
      <p className={`banner ${note.tone} spaced`} role={note.tone === 'error' ? 'alert' : 'status'}>
        {t(note.key, noteVars(note))}
      </p>
    ) : null;

  const switchDemoBus = (kind: DemoBusKind) => {
    currentDemoBus()?.replace(demoServos(kind));
    clearResults(sessionId);
  };

  const ready = !!single && blocker === null && !job;
  const jointName = (id: number) => {
    const joint = jointById(id);
    return joint ? t(`joint.${joint.name}` as MessageKey) : '';
  };

  return (
    <div className="grid">
      {ruleBlocker && ruleBlocker !== 'checking' && <p className="banner warn">{t(`blocker.${ruleBlocker}` as MessageKey)}</p>}
      {otherJob && <p className="banner warn">{t('busy.board' as MessageKey, { job: translateIn(otherJob, 'nav', lang) })}</p>}
      <section className="liquid glass-card card">
        <div className="card-head">
          <div>
            <h2>{t('title')}</h2>
            <p className="lead">{t('lead')}</p>
          </div>
          <button className="btn btn-primary" disabled={!setup || blocker !== null || job !== null} onClick={act('scan', scanServos)}>
            {job === 'scan' && <span className="spinner" />}
            {job === 'scan' && progress ? t('scanning', { done: progress[0], total: progress[1] }) : found ? t('rescan') : t('scan')}
          </button>
        </div>
        {simulated && (
          <p className="sub">
            {t('demo.label')}{' '}
            <button className="btn btn-quiet" disabled={job !== null} onClick={() => switchDemoBus('one')}>
              {t('demo.one')}
            </button>{' '}
            <button className="btn btn-quiet" disabled={job !== null} onClick={() => switchDemoBus('duck')}>
              {t('demo.duck')}
            </button>
          </p>
        )}
        {found && found.length === 0 && <p className="banner warn">{t('found.none')}</p>}
        {found && found.length > 1 && <p className="banner warn">{t('found.many', { count: found.length, ids: found.join(', ') })}</p>}
        {details && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('col.id')}</th>
                  <th>{t('col.model')}</th>
                  <th className="num">{t('col.position')}</th>
                  <th className="num">{t('col.offset')}</th>
                  <th>{t('col.lock')}</th>
                  <th className="num">{t('col.power')}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    {details.id} {jointName(details.id)}
                  </td>
                  <td>
                    <span className={`tag ${details.supported ? 'ok' : 'bad'}`}>
                      {details.supported ? t('model.ok') : t('model.unknown', { identity: details.identity.join(' ') })}
                    </span>
                  </td>
                  <td className="num">
                    {details.position ?? '—'}
                    {details.position === CENTER && <span className="tag ok inline-tag">{t('centered')}</span>}
                  </td>
                  <td className="num">{details.offset}</td>
                  <td>
                    <span className={`tag ${details.lock === 1 ? 'ok' : 'warn'}`}>{t(details.lock === 1 ? 'lock.1' : 'lock.0')}</span>
                  </td>
                  <td className="num">
                    {details.voltage.toFixed(1)} V · {details.temperature} °C
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        {noteIn('scan')}
      </section>

      {single && (
        <div className="grid grid-2">
          <section className="liquid glass-card card">
            <h2>{t('center.title')}</h2>
            <p className="lead">{t('center.hint')}</p>
            <button className="btn btn-primary" disabled={!ready || single.position === null} onClick={act('center', centerServo)}>
              {job === 'center' && <span className="spinner" />}
              {job === 'center' ? t('center.running') : t('center.button')}
            </button>
            {single.position === null && <p className="sub spaced">{t('center.noPosition')}</p>}
            {noteIn('center')}
          </section>
          <section className="liquid glass-card card">
            <h2>{t('id.title')}</h2>
            <p className="lead">{t('id.hint')}</p>
            <div className="field-row">
              <label className="field">
                <span>{t('col.id')}</span>
                <select className="input wide" value={target} disabled={job !== null} onChange={(e) => setTarget(Number(e.target.value))}>
                  {DUCK_IDS.map((id) => (
                    <option key={id} value={id}>
                      {t('id.joint', { id, joint: jointName(id) })}
                      {id === single.id ? t('id.current') : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn-primary" disabled={!ready || target === single.id} onClick={act('id', (link) => changeServoId(link, target))}>
                {job === 'id' && <span className="spinner" />}
                {job === 'id' ? t('id.running') : t('id.button', { id: target })}
              </button>
            </div>
            {noteIn('id')}
          </section>
        </div>
      )}
    </div>
  );
}
