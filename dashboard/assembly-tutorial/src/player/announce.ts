// Spoken confirmations for the hands-on steps, in the narrator's voice: a short chime, then one or more clips in turn
// ("ID n set successfully", "disconnect the battery first, then wire them", "all five are connected").
// Silent when the player is muted. While they speak, the narration waits (see usePlayback).
import { asset } from '../data/load';
import type { Lang } from '../data/types';

export type Cue = number | 'wire' | 'wired';

let audio: AudioContext | null = null;
let speakingUntil = 0;
let current: HTMLAudioElement | null = null;

/** True while a confirmation is being spoken. */
export const announcing = () => performance.now() < speakingUntil;

function chime() {
  try {
    audio ??= new AudioContext();
    const now = audio.currentTime;
    for (const [freq, at] of [[880, 0], [1318.5, 0.12]] as const) {
      const osc = audio.createOscillator(); const gain = audio.createGain();
      osc.type = 'sine'; osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.25, now + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.45);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + at); osc.stop(now + at + 0.5);
    }
  } catch { /* no audio device: the on-screen notice is enough */ }
}

const TEXT: Record<'wire' | 'wired', Record<Lang, string>> = {
  wire: { zh: '五只都设好了。先断开电池，再把它们连起来。' },
  wired: { zh: '检查通过，舵机都已连接。' },
};
const textOf = (cue: Cue, lang: Lang) => (typeof cue === 'number' ? (`ID ${cue}，设置成功。`) : TEXT[cue][lang]);

/** Plays the narrator's clips for these cues one after another (audio/cues/<lang>/id-<cue>.m4a, made by
 *  `./oxbot-duck narration`). A clip that is missing or cannot play is spoken by the browser instead. */
export function announce(cues: Cue[], lang: Lang, muted: boolean) {
  if (muted || !cues.length) return;
  current?.pause();
  chime();
  speakingUntil = performance.now() + 350 + 2500 * cues.length;      // a first guess; corrected as each clip loads and ends
  const queue = [...cues];
  const next = () => {
    const cue = queue.shift();
    if (cue === undefined) { speakingUntil = 0; current = null; return; }
    const fallback = () => {
      if (typeof speechSynthesis === 'undefined') { next(); return; }
      const say = new SpeechSynthesisUtterance(textOf(cue, lang));
      say.lang = 'zh-CN';
      say.onend = next; say.onerror = next;
      speakingUntil = performance.now() + 4000 * (queue.length + 1);
      speechSynthesis.cancel(); speechSynthesis.speak(say);
    };
    const clip = new Audio(asset(`audio/cues/${lang}/id-${cue}.m4a`));
    current = clip;
    clip.addEventListener('loadedmetadata', () => { speakingUntil = performance.now() + (clip.duration + 0.3) * 1000 + 3000 * queue.length; }, { once: true });
    clip.addEventListener('ended', next, { once: true });
    clip.addEventListener('error', fallback, { once: true });
    clip.play().catch(fallback);
  };
  window.setTimeout(next, 350);                                    // after the chime
}
