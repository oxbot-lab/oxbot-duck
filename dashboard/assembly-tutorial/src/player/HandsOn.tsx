// Web side of a hands-on step: the guided work area beside the step and the banner over the 3D view while
// playback waits. The learner goes through the stages one at a time; each stage shows what to do and one button.
import { useEffect, useRef, useState } from 'react';
import { text } from '../data/load';
import type { HandsOnStage } from '../data/types';
import { candidatesFor, currentStage, type BenchProgress } from '../handsOn';
import { t } from '../i18n';
import { browserProblem, usbSupported } from '../servoid/board';
import { simulationAllowed, useBench, watchForBoard, watchForServo } from '../servoid/bench';
import { say } from '../servoid/strings';
import { usePlayer } from '../store';
import { announce, type Cue } from './announce';
import { CalStage } from '../calib/CalStage';
import { calProgress, useCal } from '../calib/session';

function useHandsOn() {
  const step = usePlayer((s) => s.timeline.steps[s.stepIndex]);
  const waiting = usePlayer((s) => s.waitingForHandsOn());
  const reached = usePlayer((s) => s.handsOnReached[s.timeline.steps[s.stepIndex].id] ?? 0);
  const { link, found } = useBench();
  // Each of these steps works on its own chain: the servos numbered in earlier steps are unplugged by then, and a servo
  // added now may well carry one of their IDs from earlier use, so nothing is excluded on that account.
  const earlier: number[] = [];
  const cal = useCal();
  const bench: BenchProgress = { connected: link !== null, scanned: found !== null, found: found ?? [], cal: calProgress(cal) };
  const spec = step.spec.handsOn;
  const at = spec ? currentStage(spec, bench, earlier, reached) : 0;
  // Remember how far this step has got: ID stages stay done while the battery is unplugged for the next cable.
  useEffect(() => { if (spec) usePlayer.getState().reachStage(step.id, at); }, [spec, step.id, at]);
  return { step, spec, waiting, at, earlier, complete: Boolean(spec) && at >= spec!.stages.length };
}

/** Development only: buttons that stand in for hardware (see simulationAllowed). */
function SimControls({ stage }: { stage: HandsOnStage }) {
  const { link, demo } = useBench();
  if (!simulationAllowed()) return null;
  const bench = useBench.getState();
  return (
    <div className="bench-sim">
      <span>DEV</span>
      {stage.kind === 'board' && !link && <button type="button" onClick={() => bench.useDemo()}>simulate board</button>}
      {stage.kind !== 'board' && demo && <button type="button" onClick={() => bench.plugDemoServo()}>simulate: plug in a new servo</button>}
      {stage.kind === 'assign' && demo && <button type="button" onClick={() => bench.clearDemoBus()}>simulate: battery off, cable moved</button>}
      {stage.kind === 'assign' && stage.solo && demo && <button type="button" onClick={() => bench.demoSolo()}>simulate: cable on a new servo alone</button>}
      {stage.kind === 'calJoints' && demo && <button type="button" onClick={() => bench.demoChain([10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 30, 31, 32, 33, 34])}>simulate: fifteen servos</button>}
      {stage.kind === 'chain' && demo && <button type="button" onClick={() => bench.demoChain(stage.ids ?? [])}>simulate: all wired</button>}
    </div>
  );
}

// Set while a stage is passed by the learner's own word, so that it is not announced as "set successfully".
let passedByHand = false;
function passStageByHand(stage: HandsOnStage) {
  const player = usePlayer.getState();
  const step = player.timeline.steps[player.stepIndex];
  const index = step.spec.handsOn?.stages.indexOf(stage) ?? -1;
  if (index < 0) return;
  passedByHand = true;
  useBench.getState().clearNote();
  player.reachStage(step.id, index + 1);
}

function StageAction({ stage, candidates: onBus, armed }: { stage: HandsOnStage; candidates: number[]; armed: boolean }) {
  const lang = usePlayer((s) => s.lang);
  const { found, note, opening, busy } = useBench();
  const bench = useBench.getState();
  const kind = stage.kind;
  // Has the bus gone quiet (battery unplugged) since this stage opened?
  const [wentQuiet, setWentQuiet] = useState(found?.length === 0);
  if (!wentQuiet && found?.length === 0) setWentQuiet(true);
  // A new chain: what answers when the stage opens is still the previous chain, to be left alone. It counts as gone once
  // the bus has been quiet (battery off, or the cable out of both servos) or none of those servos answers any more, so
  // moving the cable with the power on is accepted too: unplugging the battery is advice, not a condition.
  const [atOpen, setAtOpen] = useState(found);
  if (atOpen === null && found !== null) setAtOpen(found);
  const previousGone = wentQuiet || (found !== null && atOpen !== null && atOpen.every((id) => !found.includes(id)));
  const candidates = stage.freshChain && !previousGone ? [] : onBus;
  const chainStage = kind === 'chain';
  useEffect(() => (chainStage ? watchForServo(() => false) : undefined), [chainStage]);
  const have = candidates.length;
  // Exactly one servo waiting for its ID: write it straight away (once per servo; a failure leaves a retry button).
  const tried = useRef<number | null>(null);
  const candidate = kind === 'assign' && have === 1 ? candidates[0] : null;
  useEffect(() => {
    // Only once the tutorial has reached this stage and is waiting for it: the write then follows the explanation.
    if (candidate === null || candidate === stage.target || busy || !armed || tried.current === candidate) return;
    tried.current = candidate;
    void useBench.getState().writeId(candidate, stage.target!);
  }, [candidate, busy, armed, stage.target]);
  // While this stage is open the page keeps looking at the bus by itself, until the stage has the servo it needs.
  useEffect(() => {
    if (kind === 'servo') return watchForServo((ids) => ids?.length === 1);
    if (kind === 'assign') return watchForServo(() => have === 1);
    return undefined;
  }, [kind, have]);
  const message = note && note.key !== 'done' && <p className={`servo-tool-note is-${note.tone}`} role={note.tone === 'error' ? 'alert' : 'status'}>{say(lang, note.key, note.vars)}</p>;
  const items = stage.items && <ol className="bench-items">{stage.items.map((item, i) => <li key={i}>{text(item, lang)}</li>)}</ol>;

  if (kind === 'assign') {
    // One short list per servo, ticked by what the page detects: battery off (the bus goes quiet), cable in, battery
    // back (the new servo answers). The ID is then written without a click; the result shows as a notice.
    const needsCable = Boolean(stage.items?.length) && !stage.solo;
    const failed = note !== null && note.tone === 'error';
    return (
      <>
        {stage.solo && items}
        {stage.solo && have === 0 && <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t('benchLookingSolo', lang)}</p>}
        {needsCable && (
          <ol className="bench-checks">
            <li className={wentQuiet ? 'is-done' : have === 1 ? 'is-skipped' : 'is-now'}>{t('benchStepOff', lang)}</li>
            <li className={have === 1 ? 'is-done' : wentQuiet ? 'is-now' : ''}>{text(stage.items![0], lang)}</li>
            <li className={have === 1 ? 'is-done' : ''}>{t('benchStepOn', lang)}</li>
          </ol>
        )}
        {have === 1 && !failed && <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t('benchWriting', lang, { old: candidates[0], id: stage.target! })}</p>}
        {have === 0 && !needsCable && !stage.solo && <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t('benchLookingNext', lang)}</p>}
        {have > 1 && <p className="servo-tool-note is-warn">{say(lang, 'many', { n: have, ids: candidates.join(', ') })}</p>}
        {/* Nothing answering is the normal state while the cable is being moved with the battery off: no alarm. */}
        {note?.key === 'busError' && have === 0 ? null : message}
        {have === 1 && failed && (
          <div className="bench-actions">
            <button type="button" className="bench-button" disabled={!!busy} onClick={() => void bench.writeId(candidates[0], stage.target!)}>{t('benchWrite', lang, { id: stage.target! })}</button>
          </div>
        )}
        {/* The learner may know this servo already has its ID (set earlier, or with another tool): pass it by hand. */}
        <div className="bench-actions">
          <button type="button" className="bench-button is-quiet" onClick={() => passStageByHand(stage)}>{t('benchStageDone', lang, { id: stage.target! })}</button>
        </div>
        <SimControls stage={stage} />
      </>
    );
  }
  if (kind === 'chain') {
    // All the servos of this step wired together: show which IDs answer right now, and finish when all of them do.
    const ids = stage.ids ?? [];
    const extra = (found ?? []).filter((id) => !ids.includes(id));
    return (
      <>
        {items}
        <ul className="bench-ids">{ids.map((id) => <li key={id} className={found?.includes(id) ? 'is-on' : ''}>{id}</li>)}</ul>
        <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t('benchLookingChain', lang, { n: ids.filter((id) => found?.includes(id)).length, total: ids.length })}</p>
        {extra.length > 0 && <p className="servo-tool-note is-warn">{t('benchChainExtra', lang, { ids: extra.join(', ') })}</p>}
        {/* No answer from the bus is the normal state while the cables are being connected with the battery off. */}
        {note?.key === 'busError' ? <p className="bench-hint">{t('benchChainNoPower', lang)}</p> : message}
        <SimControls stage={stage} />
      </>
    );
  }
  if (kind === 'calJoints' || kind === 'calImu' || kind === 'calSave' || kind === 'imuLive' || kind === 'jointLive' || kind === 'allLive') return <><CalStage stage={stage} lang={lang} /><SimControls stage={stage} /></>;
  if (stage.kind === 'board') {
    // The page looks for the board by itself (see watchForBoard). Chrome only lets a page see a USB device after the
    // learner has picked it once, so the first time there is a button that opens Chrome's list.
    return (
      <>
        {items}
        {usbSupported() ? (
          <>
            <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t(opening ? 'benchOpening' : 'benchLooking', lang)}</p>
            <div className="bench-actions">
              <button type="button" className="bench-button" disabled={opening} onClick={() => void bench.connect()}>{t('benchDetect', lang)}</button>
            </div>
            <p className="bench-hint">{t('benchDetectHint', lang)}</p>
          </>
        ) : <p className="servo-tool-note is-warn">{say(lang, 'unsupported')}</p>}
        {message}
        <SimControls stage={stage} />
      </>
    );
  }
  const fresh = found ?? [];
  return (
    <>
      {items}
      <p className="bench-waiting"><span className="bench-spinner" aria-hidden="true" />{t('benchLookingServo', lang)}</p>
      {fresh.length > 1 && <p className="servo-tool-note is-warn">{t('benchTooMany', lang, { n: fresh.length, ids: fresh.join(', ') })}</p>}
      {message}
      {found && fresh.length === 0 && <p className="bench-hint">{t('benchNoServo', lang)}</p>}
      <SimControls stage={stage} />
    </>
  );
}

/** Shown instead of the work area when this browser cannot talk to the board: says why and what to do. */
/** Stages that keep a live view of the real robot on screen (it stays available after the check has passed). */
const LIVE_KINDS = ['imuLive', 'jointLive', 'allLive'];

export function BrowserNotice() {
  const lang = usePlayer((s) => s.lang);
  const problem = browserProblem();
  if (!problem) return null;
  const copy = () => { void navigator.clipboard?.writeText(location.href); };
  return (
    <div className="bench-blocked" role="alert">
      <p className="bench-blocked-title">{t(problem === 'browser' ? 'needChromeTitle' : 'needSecureTitle', lang)}</p>
      <p>{t(problem === 'browser' ? 'needChromeBody' : 'needSecureBody', lang)}</p>
      <p className="bench-blocked-url">{location.href}</p>
      <div className="bench-actions">
        <button type="button" className="bench-button" onClick={copy}>{t('copyAddress', lang)}</button>
        {problem === 'browser' && <a className="bench-button is-quiet" href="https://www.google.com/chrome/" target="_blank" rel="noreferrer">{t('getChrome', lang)}</a>}
      </div>
    </div>
  );
}

const BOARD_STAGE: HandsOnStage = { id: 'board', kind: 'board', title: { zh: '' } };

/** The work area: a numbered list of stages; done ones are ticked, the current one is open with its button. */
export function Workbench() {
  const lang = usePlayer((s) => s.lang);
  const { step, spec, waiting, at, earlier, complete } = useHandsOn();
  const { demo, found, voltage, link } = useBench();
  const card = useRef<HTMLElement>(null);
  // When playback stops for the learner, bring the work area into view.
  useEffect(() => { if (waiting) card.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [waiting]);
  // While the page waits, park the 3D view on the moment of the animation that shows the current stage: the camera is on
  // that cable and the two sockets are marked.
  const current = spec?.stages[Math.min(at, (spec?.stages.length ?? 1) - 1)];
  const showAt = current?.pauseAt === undefined ? current?.showAt : undefined;
  useEffect(() => {
    if (waiting && showAt !== undefined && !complete) usePlayer.getState().seek(step.start + showAt);
  }, [waiting, showAt, complete, step.start]);
  // A stage with its own stop: if the playhead is somewhere else while the page waits (scrubbed, reloaded, an earlier
  // stage went back), bring it to that stage's moment so the view and the marked sockets match what is being asked.
  const gate = current?.pauseAt;
  useEffect(() => {
    if (!waiting || complete || gate === undefined) return;
    // A stage that has just passed starts playback again in this same update: check the live state, not the one this
    // render saw, or the playhead would be moved to the next stop and the narration in between skipped.
    if (!usePlayer.getState().waitingForHandsOn()) return;
    if (Math.abs(usePlayer.getState().time - (step.start + gate)) > 0.3) usePlayer.getState().seek(step.start + gate);
  }, [waiting, complete, gate, step.start, at]);
  // Stages that are already done when the step opens (board still connected from before, IDs set earlier) must not
  // skip any of the step's video: playback always runs from where it is and only stops at the stage still open
  // (see holdAtStage), where the camera is on that servo and its socket is marked.
  const active = Boolean(spec);
  useEffect(() => (active ? watchForBoard() : undefined), [active]);
  const player = usePlayer.getState();
  const fresh = found ?? [];
  const blocked = browserProblem() !== null && !demo;
  // The last ID written on this connection: shown as a notice until the next one.
  const lastNote = useBench((b) => b.note);
  const wrote = lastNote?.key === 'done' ? Number(lastNote.vars?.id) : null;
  // Say it out loud as well, once per ID.
  // Say each success out loud, once: when a stage is passed while this page is watching (whether the ID was written now
  // or the servo already had it). Before the wiring stage it also says to disconnect the battery first.
  const seen = useRef<{ step: string; at: number } | null>(null);
  useEffect(() => {
    const before = seen.current;
    seen.current = { step: step.id, at };
    if (!spec || !before || before.step !== step.id || at <= before.at || !link) return;
    if (passedByHand) { passedByHand = false; return; }
    const passed = spec.stages[at - 1];
    const cues: Cue[] = [];
    if (passed.kind === 'assign' && passed.target !== undefined) cues.push(passed.target);
    if (passed.kind === 'chain') cues.push('wired');
    if (spec.stages[at]?.kind === 'chain') cues.push('wire');
    announce(cues, lang, usePlayer.getState().muted);
  }, [spec, step.id, at, link, lang]);
  // A step that only hands out IDs still needs the board: if it is not connected (page reopened, cable pulled), detect it here.
  if (!spec) return null;
  const reconnect = !link && !spec.stages.some((stage) => stage.kind === 'board');
  return (
    <section ref={card} className={`bench${waiting ? ' is-waiting' : ''}`} aria-label={t('benchTitle', lang)}>
      <header className="bench-head">
        <h2>{t('benchTitle', lang)}</h2>
        {!blocked && <span className="bench-count">{Math.min(at + 1, spec.stages.length)} / {spec.stages.length}</span>}
      </header>
      {blocked && <BrowserNotice />}
      {!blocked && <p className="bench-lead">{t(complete ? 'benchLeadDone' : waiting ? 'benchLeadWaiting' : spec.stages.some((stage) => stage.kind === 'assign') ? 'benchLead' : spec.stages.some((stage) => stage.kind.startsWith('cal')) ? 'benchLeadCal' : spec.stages.some((stage) => LIVE_KINDS.includes(stage.kind)) ? 'benchLeadLive' : 'benchLeadWire', lang)}</p>}
      {reconnect && !blocked && (
        <div className="bench-reconnect">
          <p className="bench-title">{t('benchReconnect', lang)}</p>
          <StageAction stage={BOARD_STAGE} candidates={[]} armed={false} />
        </div>
      )}
      {wrote && !blocked && !(complete && spec.stages[spec.stages.length - 1].kind === 'chain') && <p className="bench-success" role="status">{t(complete ? 'benchSetOkLast' : spec.stages[at]?.kind === 'chain' ? 'benchSetOkWire' : 'benchSetOk', lang, { id: wrote })}</p>}
      <ol className="bench-stages" hidden={blocked}>
        {spec.stages.map((stage, index) => {
          const state = index < at ? 'is-done' : index === at ? 'is-current' : 'is-later';
          return (
            <li key={stage.id} className={state} aria-current={index === at ? 'step' : undefined}>
              <span className="bench-number" aria-hidden="true">{index < at ? '✓' : index + 1}</span>
              <div className="bench-body">
                <p className="bench-title">{text(stage.title, lang)}</p>
                {index === at && stage.detail && <p className="bench-detail">{text(stage.detail, lang)}</p>}
                {index === at && !reconnect && <StageAction stage={stage} armed={waiting} candidates={stage.kind === 'assign' ? candidatesFor(spec, index, found ?? [], earlier) : []} />}
              </div>
            </li>
          );
        })}
      </ol>
      {link && (
        <p className="bench-status">
          {t(demo ? 'benchDemoBoard' : 'benchBoardFound', lang)}
          {voltage !== null && <> · {say(lang, 'voltage', { v: voltage.toFixed(1) })}</>}
          <button type="button" className="tool-link" onClick={() => useBench.getState().disconnect()}>{say(lang, 'disconnect')}</button>
        </p>
      )}
      {complete && (
        <div className="bench-done">
          <p>{text(spec.done, lang).replace('{id}', String(fresh[0] ?? ''))}</p>
          {/* After the IMU check the live view and "calibrate again" stay available; there is nothing to confirm. */}
          {spec.stages.some((s) => LIVE_KINDS.includes(s.kind))
            ? <CalStage stage={spec.stages.find((s) => LIVE_KINDS.includes(s.kind))!} lang={lang} />
            : <button type="button" className="bench-button" onClick={player.finishHandsOn}>{text(spec.next, lang)}</button>}
        </div>
      )}
      {!complete && <button type="button" className="bench-button is-quiet bench-skip" onClick={player.finishHandsOn}>{t('handsOnSkip', lang)}</button>}
    </section>
  );
}

export function HandsOnBanner() {
  const lang = usePlayer((s) => s.lang);
  const { spec, waiting, complete } = useHandsOn();
  const needsBoard = usePlayer((s) => Boolean(s.timeline.steps[s.stepIndex].spec.servoIds?.length || s.timeline.steps[s.stepIndex].spec.handsOn));
  const demo = useBench((s) => s.demo);
  const player = usePlayer.getState();
  // Wrong browser for this step: say so as soon as the step opens, not only when playback stops.
  if (needsBoard && browserProblem() && !demo) {
    return <div className="hands-on-banner is-blocked" role="alert"><span>{t(browserProblem() === 'browser' ? 'needChromeBanner' : 'needSecureBanner', lang)}</span></div>;
  }
  if (!spec || !waiting) return null;
  return (
    <div className="hands-on-banner" role="status">
      <span>{t(complete ? 'benchLeadDone' : 'handsOnBanner', lang)}</span>
      {complete
        ? <button type="button" className="tool-button is-primary" onClick={player.finishHandsOn}>{text(spec.next, lang)}</button>
        : <button type="button" className="tool-button" onClick={player.finishHandsOn}>{t('handsOnSkip', lang)}</button>}
    </div>
  );
}
