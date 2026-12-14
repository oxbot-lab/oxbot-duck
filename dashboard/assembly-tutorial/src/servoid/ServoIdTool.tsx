// 教程中没有分段工作台的编号步骤，使用这个工具逐颗编号。
import { useEffect, useState } from 'react';
import { say } from './strings';
import { BrowserNotice } from '../player/HandsOn';
import { usePlayer } from '../store';
import { usbSupported } from './board';
import { idsBefore, planIds } from '../handsOn';
import { simulationAllowed, useBench, watchForBoard } from './bench';
import { DUCK_IDS } from '../../../src/modules/servoSetup/protocol';

const JOINT: Record<number, string> = {
  10: '右腿 · 髋偏航', 11: '右腿 · 髋侧摆', 12: '右腿 · 髋俯仰', 13: '右腿 · 膝', 14: '右腿 · 踝',
  20: '左腿 · 髋偏航', 21: '左腿 · 髋侧摆', 22: '左腿 · 髋俯仰', 23: '左腿 · 膝', 24: '左腿 · 踝',
  30: '颈部 · 下', 31: '颈部 · 上', 32: '头部 · 连接架内', 33: '头部 · 连接架后', 34: '头部 · 下巴',
};

export function ServoIdTool() {
  const lang = usePlayer((s) => s.lang);
  const targets = usePlayer((s) => s.timeline.steps[s.stepIndex]!.spec.servoIds);
  const { link, demo, found, voltage, busy, note } = useBench();
  const bench = useBench.getState();
  const [choice, setChoice] = useState<{ next: number | null; id: number } | null>(null);
  // 前面几步编好号的舵机仍然接着，剩下的一颗才是本步要改号的。
  const earlier = usePlayer((s) => idsBefore(s.timeline.steps, s.stepIndex).join(','));
  const plan = planIds(found ?? [], earlier ? earlier.split(',').map(Number) : [], targets ?? []);
  const fresh = plan.candidates;
  const next = plan.next;
  const target = choice && choice.next === next && !found?.includes(choice.id) ? choice.id : next;
  const shown = Boolean(targets?.length);
  useEffect(() => (shown ? watchForBoard() : undefined), [shown]);
  if (!targets?.length) return null;
  const connect = () => bench.connect();
  const disconnect = () => bench.disconnect();
  const scan = () => bench.scan();
  const write = () => bench.writeId(fresh[0]!, target!);

  return (
    <section className="card servo-tool" aria-label={say(lang, 'title')}>
      <h2 className="eyebrow">{say(lang, 'title')}</h2>
      <p className="servo-tool-lead">{say(lang, 'lead')}</p>
      {!link && (
        <div className="servo-tool-actions">
          {usbSupported() ? <button type="button" className="tool-button is-primary" onClick={() => void connect()}>{say(lang, 'connect')}</button>
            : <BrowserNotice />}
          {simulationAllowed() && <button type="button" className="tool-button" onClick={() => bench.useDemo()}>DEV · {say(lang, 'demo')}</button>}
        </div>
      )}
      {link && (
        <>
          <p className="servo-tool-status">
            {say(lang, 'connected')}{demo ? say(lang, 'demoBoard') : 'Oxbot Duck'}
            {voltage !== null && <> · {say(lang, 'voltage', { v: voltage.toFixed(1) })}</>}
            <button type="button" className="tool-link" onClick={disconnect}>{say(lang, 'disconnect')}</button>
          </p>
          <div className="servo-tool-actions">
            {demo && <button type="button" className="tool-button" disabled={!!busy} onClick={() => bench.plugDemoServo()}>{say(lang, 'plug')}</button>}
            <button type="button" className="tool-button is-primary" disabled={!!busy} onClick={() => void scan()}>
              {Array.isArray(busy) ? say(lang, 'scanning', { done: busy[0], total: busy[1] }) : say(lang, 'scan')}
            </button>
          </div>
          {found && !busy && !note && (
            found.length === 0 ? <p className="servo-tool-note is-warn">{say(lang, 'none')}</p>
              : fresh.length > 1 ? <p className="servo-tool-note is-warn">{say(lang, 'many', { n: fresh.length, ids: fresh.join(', ') })}</p>
                : fresh.length === 0 ? <p className={`servo-tool-note ${next === null ? 'is-ok' : 'is-warn'}`}>{say(lang, next === null ? 'allDone' : 'noNew')}</p> : null
          )}
          {found && fresh.length === 1 && (
            <div className="servo-tool-write">
              <p>{say(lang, 'fresh', { id: fresh[0]! })}</p>
              <div className="servo-tool-actions">
                <select value={target ?? ''} onChange={(e) => setChoice({ next, id: Number(e.target.value) })} aria-label={say(lang, 'setTo')}>
                  {DUCK_IDS.filter((id) => !found.includes(id)).sort((a, b) => a - b).map((id) => (
                    <option key={id} value={id}>{id} · {JOINT[id]}</option>
                  ))}
                </select>
                <button type="button" className="tool-button is-primary" disabled={!!busy || target === null} onClick={() => void write()}>{say(lang, 'setTo')} {target ?? ''}</button>
              </div>
            </div>
          )}
        </>
      )}
      {note && <p className={`servo-tool-note is-${note.tone}`} role={note.tone === 'error' ? 'alert' : 'status'}>{say(lang, note.key, note.vars)}</p>}
      <ul className="servo-ids" aria-label={say(lang, 'legend')}>
        {targets.map((id) => (
          <li key={id} className={targets.indexOf(id) < plan.set ? 'is-set' : id === next ? 'is-next' : ''}>
            <strong>{id}</strong><span>{JOINT[id] ?? ''}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
