import { useEffect, useRef } from 'react';
import { text } from '../data/load';
import { formatTime, t } from '../i18n';
import { SPEEDS, usePlayer } from '../store';
import { IconMuted, IconNext, IconPause, IconPlay, IconPrev, IconReplay, IconView, IconVolume } from './icons';

export function PlaybackBar() {
  const timeline = usePlayer((s) => s.timeline);
  const lang = usePlayer((s) => s.lang);
  const playing = usePlayer((s) => s.playing);
  const muted = usePlayer((s) => s.muted);
  const speed = usePlayer((s) => s.speed);
  const autoAdvance = usePlayer((s) => s.autoAdvance);
  const stepIndex = usePlayer((s) => s.stepIndex);
  const waiting = usePlayer((s) => s.waitingForHandsOn());   // held at a hands-on step: the checklist moves on, not Play
  const player = usePlayer.getState();
  const fill = useRef<HTMLDivElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);

  // The progress bar moves every frame, so it is written straight to the DOM instead of through React state.
  useEffect(() => {
    const paint = (time: number) => {
      const tl = usePlayer.getState().timeline;
      if (fill.current) fill.current.style.width = `${(time / tl.duration) * 100}%`;
      if (clock.current) clock.current.textContent = `${formatTime(time)} / ${formatTime(tl.duration)}`;
      if (range.current && document.activeElement !== range.current) range.current.value = String(time);
    };
    paint(usePlayer.getState().time);
    return usePlayer.subscribe((state) => paint(state.time));
  }, [timeline]);

  const step = timeline.steps[stepIndex];
  return (
    <div className="playback">
      <div className="scrub" ref={track}>
        <div className="scrub-rail">
          <div className="scrub-fill" ref={fill} />
          {timeline.steps.slice(1).map((s) => (
            <span key={s.id} className={`scrub-mark${s.indexInChapter === 0 ? ' is-chapter' : s.partInSection > 0 ? ' is-part' : ''}`} style={{ left: `${(s.start / timeline.duration) * 100}%` }} />
          ))}
        </div>
        <input ref={range} className="scrub-input" type="range" min={0} max={timeline.duration} step={1 / timeline.fps} defaultValue={0}
          aria-label={t('step', lang)} onChange={(e) => player.seek(Number(e.target.value))} />
      </div>
      <div className="controls">
        <div className="controls-group">
          <button type="button" className="icon-button" title={t('prev', lang)} aria-label={t('prev', lang)} onClick={player.prevStep}><IconPrev /></button>
          <button type="button" className={playing ? 'play-button' : 'play-button is-paused'} title={t(playing ? 'pause' : 'play', lang)} aria-label={t(playing ? 'pause' : 'play', lang)} onClick={player.toggle}>
            {playing ? <IconPause /> : <IconPlay />}
            {!playing && !waiting && <span className="play-hint" aria-hidden="true">{t('playHint', lang)}</span>}
          </button>
          <button type="button" className="icon-button" title={t('next', lang)} aria-label={t('next', lang)} onClick={player.nextStep}><IconNext /></button>
          <button type="button" className="icon-button" title={t('replay', lang)} aria-label={t('replay', lang)}
            onClick={() => { player.goStep(stepIndex); player.play(); }}><IconReplay /></button>
        </div>
        <div className="now">
          <span className="now-step">{step.chapterIndex + 1}.{step.sectionIndex + 1}</span>
          <span className="now-title">{text(step.sectionTitle, lang)}</span>
        </div>
        <div className="controls-group">
          <span className="clock" ref={clock} />
          <label className="switch" title={t('autoAdvance', lang)}>
            <input type="checkbox" checked={autoAdvance} onChange={(e) => player.set({ autoAdvance: e.target.checked })} />
            <span>{t('autoAdvance', lang)}</span>
          </label>
          <button type="button" className="speed-button" title={t('speed', lang)} aria-label={`${t('speed', lang)} ${speed}×`}
            onClick={() => player.set({ speed: SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] })}>{speed}×</button>
          <button type="button" className="icon-button" title={t(muted ? 'unmute' : 'mute', lang)} aria-label={t(muted ? 'unmute' : 'mute', lang)}
            aria-pressed={muted} onClick={() => player.set({ muted: !muted })}>{muted ? <IconMuted /> : <IconVolume />}</button>
          <button type="button" className="icon-button" title={t('resetView', lang)} aria-label={t('resetView', lang)}
            onClick={() => player.set({ userCamera: false })}><IconView /></button>
        </div>
      </div>
    </div>
  );
}
