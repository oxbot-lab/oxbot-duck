import { useEffect } from 'react';
import { asset } from '../data/load';
import { usePlayer } from '../store';
import { announcing } from './announce';

/** Runs playback: narration audio is the clock while it speaks, a frame timer otherwise. Also binds the keyboard. */
export function usePlayback() {
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    let current = '';
    let last = performance.now();
    let raf = 0;

    // While a narration clip is playing, the audio element is the clock and the timeline follows it.
    // Re-seeking the audio to chase a separate timer is what makes speech stutter, so the audio is only
    // ever seeked when the learner jumps (or a new step starts); otherwise it plays through untouched.
    let written = -1; // the time this loop last wrote to the store; anything else means an outside seek

    const loop = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.1); // a background tab must not jump ahead
      last = now;
      const player = usePlayer.getState();
      const step = player.timeline.steps[player.stepIndex];
      const local = player.time - step.start;
      const clip = step.audio;
      // A clip that has played to its end must not be started again (play() on an ended clip restarts it from zero
      // and would drag the timeline back to the start of the step): the frame timer carries on from there.
      const finished = Boolean(clip) && current === asset(clip!.file) && audio.ended && local >= clip!.duration - 0.6;
      const speaking = player.playing && clip && local < clip.duration - 0.05 && !finished;
      // A spoken confirmation ("ID 11 set successfully") has the floor: narration and animation wait for it.
      // `written` is left alone: if the playhead is moved meanwhile (a stage passed, the view parked on a stop), that
      // must still count as a jump afterwards, or the narration would resume from its old position and drag the
      // timeline back there.
      if (announcing()) { if (!audio.paused) audio.pause(); raf = requestAnimationFrame(loop); return; }
      // Starting again from a pause: the narration always resumes from where the timeline is, never from wherever the
      // audio element happened to stop.
      if (clip && player.playing && audio.paused && current === asset(clip.file) && Math.abs(audio.currentTime - local) > 0.25) audio.currentTime = Math.max(0, local);

      if (!speaking) {
        if (!audio.paused) audio.pause();
        player.tick(dt * player.speed);
      } else {
        const src = asset(clip.file);
        const jumped = player.time !== written;
        audio.muted = player.muted;
        if (audio.playbackRate !== player.speed) audio.playbackRate = player.speed;   // pitch is preserved by the browser
        if (current !== src) { current = src; audio.src = src; audio.currentTime = local; }
        else if (jumped && Math.abs(audio.currentTime - local) > 0.05) audio.currentTime = local;
        if (audio.paused) audio.play().catch(() => { /* autoplay blocked until the first click */ });
        // Follow the audio once it is actually running; until then hold still rather than run ahead of it.
        if (!audio.seeking && audio.readyState >= 2 && !audio.paused) {
          const next = step.start + Math.min(audio.currentTime, clip.duration);
          // The narration is the clock here, so the stage stops of a hands-on step have to be honoured here too.
          if (player.holdAtStage(next)) audio.pause(); else player.seek(next);
        }
      }
      written = usePlayer.getState().time;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select, button')) return;
      const player = usePlayer.getState();
      if (event.code === 'Space') { event.preventDefault(); player.toggle(); }
      else if (event.code === 'ArrowRight') player.nextStep();
      else if (event.code === 'ArrowLeft') player.prevStep();
    };
    window.addEventListener('keydown', onKey);

    return () => { cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); audio.pause(); };
  }, []);
}
