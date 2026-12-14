// 遥控器：链路质量、每个动作用哪个开关（SwitchesCard.tsx）、16 个通道（标出每个通道是干什么的），和对频。
// 对频的进度在 store.ts（要等遥控器，切页也不能丢），各种判断在 logic.ts；这里只显示。

import { useEffect, useMemo, useState } from 'react';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { useDuckState, useServices, useSession } from '../../services';
import { useActionBlocker } from '../../services/facts';
import { byHand, slotName, SlotState, useModelInfos } from '../models';
import type { SlotName } from '../models';
import { BIND_WITHIN_MS } from './flow';
import type { StepState } from './logic';
import { channelRoles, isBinding, staleSeconds, stepState } from './logic';
import { useSwitches } from './queries';
import { rxBindRule } from './rule';
import { bindViewOf, startBind, useBind } from './store';
import type { ReceiverKey } from './strings';
import { SwitchesCard } from './SwitchesCard';

const useReceiverT = () => useT<ReceiverKey>('receiver');

/** 等的时候每 0.25 秒走一下页面上的秒数（只是显示，判断在 store 里） */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!running) {
      return;
    }
    const id = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(id);
  }, [running]);
  return now;
}

function BindCard() {
  const { t, why } = useReceiverT();
  const blocker = useActionBlocker(rxBindRule);
  const services = useServices();
  const { session, sessionId } = useSession();
  const s = bindViewOf(useBind(), sessionId);
  const busy = isBinding(s);
  const now = useNow(s.phase === 'waitingDrop' || s.phase === 'binding');
  const elapsed = s.phase === 'binding' ? Math.max(0, (now - s.since) / 1000) : 0;

  const start = () => {
    if (session && window.confirm(t('bind.confirm'))) {
      void startBind({ session, sessionId, duck: services.duck });
    }
  };

  return (
    <section className="liquid glass-card card">
      <div className="card-head">
        <div>
          <h2>{t('bind.title')}</h2>
          <p className="lead">{t('bind.lead')}</p>
        </div>
        <button className="btn btn-primary" disabled={busy || blocker !== null} onClick={start}>
          {busy && <span className="spinner" />}
          {s.phase === 'done' || s.phase === 'failed' ? t('bind.again') : t('bind.start')}
        </button>
      </div>
      {blocker && blocker !== 'checking' && <p className="sub warn-text">{t(`blocker.${blocker}` as MessageKey)}</p>}
      {s.phase !== 'idle' && (
        <ol className="flash-steps">
          <BindStep label={t('bind.step.send')} state={stepState(s, 'send')} note={null} />
          <BindStep
            label={t('bind.step.drop')}
            state={stepState(s, 'drop')}
            note={s.phase === 'waitingDrop' ? t('bind.waitingDrop') : null}
          />
          <BindStep
            label={t('bind.step.remote')}
            state={stepState(s, 'remote')}
            note={s.phase === 'binding' ? t('bind.binding', { elapsed: Math.floor(elapsed), limit: BIND_WITHIN_MS / 1000 }) : null}
          />
        </ol>
      )}
      {s.phase === 'done' && (
        <p className="banner ok spaced" role="status">
          {t('bind.done', { lq: s.lq ?? '—' })}
        </p>
      )}
      {s.phase === 'failed' && (
        <p className="banner error spaced" role="alert">
          {t(`bind.error.${s.error}` as ReceiverKey, { error: s.detail ?? '', reason: s.reason ? why(s.reason) : '' })}
        </p>
      )}
    </section>
  );
}

function BindStep({ label, state, note }: { label: string; state: StepState; note: string | null }) {
  return (
    <li className={state}>
      <span className="mark" aria-hidden>
        {state === 'active' ? <span className="spinner" /> : state === 'done' ? '✓' : state === 'failed' ? '!' : ''}
      </span>
      <div className="grow">
        <div>{label}</div>
        {note && <div className="sub">{note}</div>}
      </div>
    </li>
  );
}

export function ReceiverPage() {
  const { t } = useReceiverT();
  const { t: tAll } = useT();
  const rc = useDuckState((s) => s.rc);
  const { session } = useSession();
  // 读不了 SWITCHES 时只标固定用途的通道
  const { data: controls } = useSwitches();
  const infos = useModelInfos().data?.infos;
  const roles = useMemo(
    () => channelRoles(controls, (slot) => infos?.[slot]?.slot_state === SlotState.HAS_MODEL && byHand(infos[slot])),
    [controls, infos],
  );
  const nameText = (name: SlotName) =>
    name.kind === 'action' ? tAll(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : `#${name.slot}`;
  const stale = staleSeconds(rc);

  // 遥控器的通道只在有页面要的时候才读（通道条、换开关旁边的开关状态）
  useEffect(() => session?.want('rc'), [session]);

  return (
    <div className="grid">
      <section className="liquid glass-card card">
        <h2>{t('receiver.title')}</h2>
        <p className="lead">{t('receiver.lead')}</p>
        {rc?.has_link ? (
          <div className="grid grid-3">
            <div>
              <p className="label">{t('receiver.lq')}</p>
              <p className="value">{rc.uplink_link_quality}%</p>
            </div>
            <div>
              <p className="label">{t('receiver.rssi')}</p>
              <p className="value">{rc.uplink_rssi_dbm?.join(' / ')} dBm</p>
            </div>
            <div>
              <p className="label">{t('receiver.snr')}</p>
              <p className="value">{rc.uplink_snr_db} dB</p>
            </div>
          </div>
        ) : (
          <p className="value warn">{rc ? t('receiver.noLink') : '…'}</p>
        )}
        {stale !== null && <p className="sub warn-text">{t('receiver.stale', { seconds: stale.toFixed(1) })}</p>}
      </section>

      <SwitchesCard />

      <section className="liquid glass-card card">
        <h2>{t('receiver.channels')}</h2>
        <div className="channels spaced">
          {Array.from({ length: 16 }, (_, i) => {
            const us = rc?.channels_us?.[i] ?? null;
            // 988–2012 µs 满格
            const pct = us === null ? 0 : Math.max(0, Math.min(100, ((us - 988) / 1024) * 100));
            const role = roles[i + 1];
            return (
              <div className="channel" key={i}>
                <span className="ch">
                  CH{i + 1}
                  {role && <span className="who">{'key' in role ? tAll(role.key) : nameText(slotName(infos?.[role.slot], role.slot))}</span>}
                </span>
                <span className="bar">
                  <i style={{ left: 0, width: `${pct}%` }} />
                </span>
                <span className="num">
                  {us ?? '—'}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      <BindCard />
    </div>
  );
}
