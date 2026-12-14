import { create } from 'zustand';
import { DATA, PARTS } from './data/load';
import type { AudioManifest, Lang } from './data/types';
import { buildTimeline, stepIndexAt, type Timeline } from './timeline/timeline';

/** Speeds offered by the player. The default is 2x while the tutorial is being authored and reviewed. */
export const SPEEDS = [1, 1.25, 1.5, 2];
// Faster while authoring; the published build starts at normal speed.
export const DEFAULT_SPEED = import.meta.env.DEV ? 2 : 1;

interface PlayerState {
  lang: Lang;
  audio: AudioManifest | null;
  /** True once the narration manifest has been looked for (found or not). */
  audioChecked: boolean;
  timeline: Timeline;
  time: number;
  stepIndex: number;
  playing: boolean;
  /** Keep playing into the next step instead of pausing at the end of each one. */
  autoAdvance: boolean;
  muted: boolean;
  /** Playback speed of the web player (narration and animation together). The video export is always 1x. */
  speed: number;
  /** The learner has moved the camera; the scripted camera waits until the next step or a reset. */
  userCamera: boolean;
  /** After a live check has passed: turn the view so that the robot faces the viewer (until the step changes or the learner orbits). */
  faceUser: boolean;
  modelReady: boolean;
  error: string | null;
  /** Hands-on steps the learner finished or skipped (step ids). Playback waits at the end of the others. */
  handsOnDone: Record<string, boolean>;

  /** Furthest stage each hands-on step has reached (step id -> count), so ID stages do not go back when the bus goes quiet. */
  handsOnReached: Record<string, number>;
  /** Hands-on steps whose narration has played to the end at least once: from then on the page waits for the learner there. */
  handsOnHeld: Record<string, boolean>;
  reachStage(stepId: string, count: number): void;
  /** True while playback is held at the end of a hands-on step. */
  waitingForHandsOn(): boolean;
  /** Leave the current hands-on step (done or skipped) and play on. */
  finishHandsOn(): void;
  /** Do the current hands-on step again from its first stage (e.g. calibrate the IMU again). */
  redoHandsOn(stepId?: string): void;
  setAudio(audio: AudioManifest | null): void;
  setLang(lang: Lang): void;
  seek(time: number): void;
  /** Stage by stage: if playing on to `next` would pass the stop of the stage still to be detected, stop there instead
   *  (detection starts playback again, see reachStage). Used by the frame timer and by the narration clock. */
  holdAtStage(next: number): boolean;
  tick(seconds: number): void;
  play(): void;
  pause(): void;
  toggle(): void;
  goStep(index: number): void;
  nextStep(): void;
  prevStep(): void;
  set(partial: Partial<Pick<PlayerState, 'autoAdvance' | 'muted' | 'speed' | 'userCamera' | 'faceUser' | 'modelReady' | 'error' | 'audioChecked'>>): void;
}

const EPSILON = 1e-3;
const initialLang: Lang = 'zh';

/** A mistake in the dataset must not blank the page: show it in a stand-in step that names the problem. */
function initialTimeline(): { timeline: Timeline; error: string | null } {
  try {
    return { timeline: buildTimeline(DATA, PARTS, null, initialLang), error: null };
  } catch (error) {
    const message = (error as Error).message;
    const standIn = {
      ...DATA,
      groups: {},
      chapters: [{
        id: 'data-error', title: { zh: '教程数据有误' }, summary: { zh: message },
        steps: [{ id: 'data-error', mode: 'assembly3d' as const, status: 'placeholder' as const, duration: 5,
          title: { zh: '教程数据有误' }, description: { zh: message } }],
      }],
    };
    return { timeline: buildTimeline(standIn, PARTS, null, initialLang), error: message };
  }
}
const initial = initialTimeline();

export const usePlayer = create<PlayerState>((set, get) => ({
  lang: initialLang,
  audio: null,
  audioChecked: false,
  timeline: initial.timeline,
  time: 0,
  stepIndex: 0,
  playing: false,
  autoAdvance: true,
  muted: false,
  speed: DEFAULT_SPEED,
  userCamera: false,
  faceUser: false,
  modelReady: false,
  error: initial.error,
  handsOnDone: {},
  handsOnReached: {},
  handsOnHeld: {},
  reachStage(stepId, count) {
    if (count <= (get().handsOnReached[stepId] ?? 0)) return;
    const waiting = get().waitingForHandsOn() && get().timeline.steps[get().stepIndex].id === stepId;
    set({ handsOnReached: { ...get().handsOnReached, [stepId]: count } });
    // A stage has just been detected while the tutorial was waiting for it: carry on by itself.
    if (waiting) set({ playing: true });
  },

  waitingForHandsOn() {
    const { timeline, stepIndex, time, handsOnDone, playing } = get();
    const step = timeline.steps[stepIndex];
    // Held from the moment the narration reached the end; the view may then be parked elsewhere in the step (see showAt).
    void time;
    return Boolean(step.spec.handsOn) && !handsOnDone[step.id] && !playing && Boolean(get().handsOnHeld[step.id]);
  },
  finishHandsOn() {
    const { timeline, stepIndex, handsOnDone } = get();
    const step = timeline.steps[stepIndex];
    set({ handsOnDone: { ...handsOnDone, [step.id]: true } });
    if (stepIndex + 1 < timeline.steps.length) { get().goStep(stepIndex + 1); set({ playing: true }); }
  },
  redoHandsOn(stepId) {
    const { timeline } = get();
    const stepIndex = stepId ? Math.max(0, timeline.steps.findIndex((s) => s.id === stepId)) : get().stepIndex;
    const id = timeline.steps[stepIndex].id;
    const done = { ...get().handsOnDone }; delete done[id];
    set({ handsOnDone: done, handsOnReached: { ...get().handsOnReached, [id]: 0 } });
    get().goStep(stepIndex);
    set({ playing: true });
  },
  setAudio(audio) {
    retime(set, get, get().lang, audio);
  },
  setLang(lang) {
    if (lang !== get().lang) retime(set, get, lang, get().audio);
  },
  seek(time) {
    const { timeline, stepIndex } = get();
    const clamped = Math.min(Math.max(time, 0), timeline.duration);
    const next = stepIndexAt(timeline, clamped);
    set({ time: clamped, stepIndex: next, ...(next !== stepIndex ? { userCamera: false, faceUser: false } : {}) });
  },
  holdAtStage(next) {
    const { time, timeline, stepIndex, handsOnDone, handsOnReached } = get();
    const step = timeline.steps[stepIndex];
    const spec = step.spec.handsOn;
    if (!spec || handsOnDone[step.id]) return false;
    const reached = handsOnReached[step.id] ?? 0;
    const gate = reached < spec.stages.length ? spec.stages[reached].pauseAt : undefined;
    if (gate === undefined || !(time <= step.start + gate && next >= step.start + gate)) return false;
    set({ time: step.start + gate, playing: false, handsOnHeld: { ...get().handsOnHeld, [step.id]: true } });
    return true;
  },
  tick(seconds) {
    const { playing, time, timeline, stepIndex, autoAdvance, handsOnDone, handsOnReached } = get();
    if (!playing) return;
    let next = time + seconds;
    const step = timeline.steps[stepIndex];
    const stepEnd = step.end;
    const spec = step.spec.handsOn;
    const reached = handsOnReached[step.id] ?? 0;
    const pending = Boolean(spec) && !handsOnDone[step.id];
    if (get().holdAtStage(next)) return;
    // At the end of the step: wait while stages are still open; once all are detected the step counts as done.
    let held = pending;
    if (held && reached >= spec!.stages.length && next >= stepEnd - EPSILON) {
      set({ handsOnDone: { ...handsOnDone, [step.id]: true } });
      held = false;
    }
    if ((!autoAdvance || held) && next >= stepEnd - EPSILON) {
      if (held) set({ handsOnHeld: { ...get().handsOnHeld, [step.id]: true } });
      set({ time: stepEnd - EPSILON, playing: false });
      return;
    }
    if (next >= timeline.duration) {
      next = timeline.duration;
      set({ playing: false });
    }
    get().seek(next);
  },
  play() {
    const { time, timeline, stepIndex, autoAdvance } = get();
    // Waiting at the very end of a hands-on step: only the work area's own buttons move on. Parked earlier in the step,
    // Play simply replays from there (and stops at the end again).
    if (get().waitingForHandsOn() && time >= timeline.steps[stepIndex].end - 2 * EPSILON) return;
    if (time >= timeline.duration - EPSILON) get().seek(0);
    // Paused at the end of a step: Play starts the next one.
    else if (!autoAdvance && time >= timeline.steps[stepIndex].end - 2 * EPSILON) get().goStep(stepIndex + 1);
    set({ playing: true });
  },
  pause: () => set({ playing: false }),
  toggle: () => (get().playing ? get().pause() : get().play()),
  goStep(index) {
    const { timeline } = get();
    const clamped = Math.min(Math.max(index, 0), timeline.steps.length - 1);
    // Going to a step (sidebar, previous/next, replay) starts it from its beginning: forget that playback was held at
    // one of its stops, or the work area would pull the view straight back to that stop and the start would be skipped.
    const held = { ...get().handsOnHeld }; delete held[timeline.steps[clamped].id];
    set({ userCamera: false, faceUser: false, handsOnHeld: held });
    get().seek(timeline.steps[clamped].start);
  },
  nextStep: () => get().goStep(get().stepIndex + 1),
  prevStep() {
    const { time, timeline, stepIndex } = get();
    // Like a media player: first press returns to the start of this step, a second one goes back.
    get().goStep(time - timeline.steps[stepIndex].start > 1 ? stepIndex : stepIndex - 1);
  },
  set: (partial) => set(partial),
}));

/** Rebuild the timeline (language or narration timing changed) and stay at the same point of the same step. */
function retime(
  set: (p: Partial<PlayerState>) => void, get: () => PlayerState, lang: Lang, audio: AudioManifest | null,
) {
  const before = get();
  if (initial.error) { set({ lang, audio }); return; }
  const oldStep = before.timeline.steps[before.stepIndex];
  const fraction = (before.time - oldStep.start) / oldStep.duration;
  try {
    const timeline = buildTimeline(DATA, PARTS, audio, lang);
    const step = timeline.steps[Math.min(before.stepIndex, timeline.steps.length - 1)];
    set({ lang, audio, timeline, time: step.start + fraction * step.duration, stepIndex: step.index });
  } catch (error) {
    set({ error: (error as Error).message });
  }
}
