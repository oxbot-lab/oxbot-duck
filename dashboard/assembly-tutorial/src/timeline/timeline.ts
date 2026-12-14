// The timeline: pure functions from (dataset, time) to the state of every part and the camera.
// Nothing here keeps state between calls, so jumping, reversing and replaying can never drift,
// and the web player and the video exporter are guaranteed to show the same thing for the same time.
// No React, no three.js — only arithmetic on CAD-frame vectors.

import { estimateDuration, makeCues } from './cues';
import type {
  AudioManifest, CameraSpec, ChapterSpec, Cue, EaseName, Lang, PartInfo, PartRef, StepSpec, TutorialData, Vec3,
} from '../data/types';

export const APPEAR_SECONDS = 0.4;
/** How long before its first move a new part becomes visible. */
export const APPEAR_LEAD = 0.5;
const HIGHLIGHT_IN = 0.3;
const HIGHLIGHT_OUT = 0.6;
const DIM_OPACITY = 0.1;
/** 一步开始时，没在讲的零件从上一步的样子渐变到这一步的样子用的秒数。 */
const DIM_SECONDS = 0.6;
const DEFAULT_DIRECTION: Vec3 = [1, -1, 0.55];

export interface Rotation { axis: Vec3; angle: number; pivot: Vec3; swing?: number }

export interface AbsTrack {
  stepIndex: number;
  t0: number;
  t1: number;
  /** Offsets visited in order: from, ...via, to. */
  path: Vec3[];
  ease: EaseName;
  rotate?: Rotation;
  /** Group orientation held during and after the track: angle goes from `from` to `to`. */
  pose?: { axis: Vec3; pivot: Vec3; from: number; to: number; toAxis: Vec3 };
}

export interface CameraPose { target: Vec3; direction: Vec3; distance: number; fov: number }

export interface StepSpan {
  index: number;
  chapterIndex: number;
  indexInChapter: number;
  /** Numbered section within the chapter (one or more consecutive steps), and this step's place in it. */
  sectionIndex: number;
  partInSection: number;
  sectionSize: number;
  sectionFirst: number;
  sectionTitle: StepSpec['title'];
  id: string;
  spec: StepSpec;
  start: number;
  end: number;
  duration: number;
  /** Parts listed in the instruction card. */
  listed: string[];
  highlight: Set<string>;
  /** Parts that stay fully opaque when the step dims the rest. */
  focus: Set<string>;
  /** Parts shown fully assembled during this step only. */
  preview: Set<string>;
  camera: CameraPose;
  orbitDeg: number;
  cameraMoves: { start: number; end: number; direction: Vec3; target?: Vec3; zoom: number }[];
  cues: Cue[];
  audio?: { file: string; duration: number };
}

export interface ChapterSpan {
  index: number;
  id: string;
  spec: ChapterSpec;
  start: number;
  end: number;
  firstStep: number;
  lastStep: number;
}

export interface Timeline {
  lang: Lang;
  fps: number;
  duration: number;
  steps: StepSpan[];
  chapters: ChapterSpan[];
  parts: Map<string, PartInfo>;
  partIds: string[];
  tracks: Map<string, AbsTrack[]>;
  appearAt: Map<string, number>;
  /** Time from which a part is no longer shown (props cleared away). */
  hideAt: Map<string, number>;
  /** When a part starts fading towards its hideAt time. */
  fadeFrom: Map<string, number>;
  cameraBlend: number;
}

export interface PartState {
  visible: boolean;
  opacity: number;
  offset: Vec3;
  rotation: Rotation | null;
  /** Orientation of the sub-assembly the part belongs to (applied after `rotation`). */
  pose: Rotation | null;
  highlight: number;
}

export interface FrameState {
  time: number;
  stepIndex: number;
  localTime: number;
  parts: Map<string, PartState>;
  camera: { position: Vec3; target: Vec3; fov: number };
  cue: string | null;
  /** 0..1 per wire id of the current step. */
  wires: Map<string, number>;
}

// ---------- small vector helpers ----------

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const lerp3 = (a: Vec3, b: Vec3, u: number): Vec3 => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];
const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a: Vec3): Vec3 => { const l = length(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const ZERO: Vec3 = [0, 0, 0];

export const EASE: Record<EaseName, (u: number) => number> = {
  linear: (u) => u,
  inCubic: (u) => u * u * u,
  outCubic: (u) => 1 - (1 - u) ** 3,
  inOutCubic: (u) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2),
  outBack: (u) => 1 + 2.2 * (u - 1) ** 3 + 1.2 * (u - 1) ** 2,
};

/** Position along a polyline of offsets, parameterised by distance so speed is even through waypoints. */
function alongPath(path: Vec3[], u: number): Vec3 {
  if (path.length === 1) return path[0];
  if (u >= 1) return path[path.length - 1]; // exact end pose, no rounding residue
  const lengths = path.slice(1).map((p, i) => length(sub(p, path[i])));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (total === 0) return path[path.length - 1];
  let d = clamp01(u) * total;
  for (let i = 0; i < lengths.length; i++) {
    if (d <= lengths[i] || i === lengths.length - 1) return lerp3(path[i], path[i + 1], lengths[i] ? clamp01(d / lengths[i]) : 1);
    d -= lengths[i];
  }
  return path[path.length - 1];
}

// ---------- part references ----------

export function makeResolver(parts: PartInfo[], groups: Record<string, PartRef[]> = {}) {
  const ids = new Set(parts.map((p) => p.id));
  const resolveOne = (ref: string, trail: string[]): string[] => {
    if (ref.startsWith('@')) {
      const name = ref.slice(1);
      if (!(name in groups)) throw new Error(`Unknown group "${ref}"`);
      if (trail.includes(name)) throw new Error(`Group "${name}" refers to itself`);
      return resolveList(groups[name], [...trail, name]);
    }
    if (ref.startsWith('module:')) return matchOrThrow(ref, parts.filter((p) => p.module === ref.slice(7)));
    if (ref.startsWith('role:')) return matchOrThrow(ref, parts.filter((p) => p.role === ref.slice(5)));
    if (ref.startsWith('prefix:')) {
      const prefix = ref.slice(7).toLowerCase();
      return matchOrThrow(ref, parts.filter((p) => p.id.toLowerCase().startsWith(prefix)));
    }
    if (!ids.has(ref)) throw new Error(`Unknown part "${ref}"`);
    return [ref];
  };
  const matchOrThrow = (ref: string, found: PartInfo[]) => {
    if (!found.length) throw new Error(`"${ref}" matches no part`);
    return found.map((p) => p.id);
  };
  const resolveList = (refs: PartRef[] = [], trail: string[] = []): string[] => {
    const out = new Set<string>();
    for (const ref of refs) {
      if (ref.startsWith('-')) for (const id of resolveOne(ref.slice(1), trail)) out.delete(id);
      else for (const id of resolveOne(ref, trail)) out.add(id);
    }
    return [...out];
  };
  return (refs?: PartRef[]) => resolveList(refs);
}

// ---------- build ----------

function boundsOf(ids: string[], parts: Map<string, PartInfo>, offsets: Map<string, Vec3[]>) {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const id of ids) {
    const b = parts.get(id)!.bbox;
    for (const o of offsets.get(id) ?? [ZERO]) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], b[k] + o[k]);
        hi[k] = Math.max(hi[k], b[k + 3] + o[k]);
      }
    }
  }
  return { centre: scale(add(lo, hi), 0.5), radius: length(sub(hi, lo)) / 2 };
}

function resolveCamera(
  spec: CameraSpec | undefined, fallbackIds: string[], resolve: (r?: PartRef[]) => string[],
  parts: Map<string, PartInfo>, offsets: Map<string, Vec3[]>, defaultFov: number,
): { pose: CameraPose; orbitDeg: number } {
  const fov = spec?.fov ?? defaultFov;
  if (spec && 'position' in spec) {
    const d = sub(spec.position, spec.target);
    return { pose: { target: spec.target, direction: normalize(d), distance: length(d), fov }, orbitDeg: spec.orbitDeg ?? 0 };
  }
  const ids = spec ? resolve(spec.fit) : fallbackIds;
  const { centre, radius } = boundsOf(ids.length ? ids : [...parts.keys()], parts, offsets);
  const margin = spec?.margin ?? 1.25;
  const distance = (Math.max(radius, 8) * margin) / Math.sin((fov * Math.PI) / 360);
  return { pose: { target: centre, direction: normalize(spec?.direction ?? DEFAULT_DIRECTION), distance, fov }, orbitDeg: spec?.orbitDeg ?? 0 };
}

export function buildTimeline(data: TutorialData, partList: PartInfo[], audio: AudioManifest | null, lang: Lang): Timeline {
  const parts = new Map(partList.map((p) => [p.id, p]));
  const resolve = makeResolver(partList, data.groups);
  const pad = data.defaults?.stepPad ?? 0.7;
  const defaultEase = data.defaults?.ease ?? 'inOutCubic';
  const defaultFov = data.defaults?.fov ?? 32;

  const steps: StepSpan[] = [];
  const chapters: ChapterSpan[] = [];
  const tracks = new Map<string, AbsTrack[]>();
  const appearAt = new Map<string, number>();
  const hideAt = new Map<string, number>();
  const fadeFrom = new Map<string, number>();
  const lastOffset = new Map<string, Vec3>();
  const seenIds = new Set<string>();
  let clock = 0;

  data.chapters.forEach((chapter, chapterIndex) => {
    const chapterStart = clock;
    const firstStep = steps.length;
    chapter.steps.forEach((spec, indexInChapter) => {
      const where = `step "${spec.id}"`;
      if (seenIds.has(spec.id)) throw new Error(`Duplicate step id "${spec.id}"`);
      seenIds.add(spec.id);
      const start = clock;
      const index = steps.length;
      const moved = new Set<string>();
      const stepOffsets = new Map<string, Vec3[]>();
      let animationEnd = 0;

      try {
        for (const id of resolve(spec.hide)) {
          if (!hideAt.has(id)) hideAt.set(id, start);
        }
        for (const fade of spec.fadeOut ?? []) {
          if (!(fade.end > fade.start)) throw new Error('fadeOut needs start < end');
          resolve(fade.parts).forEach((id, order) => {
            const delay = (fade.stagger ?? 0) * order;
            if (!hideAt.has(id)) { hideAt.set(id, start + fade.end + delay); fadeFrom.set(id, start + fade.start + delay); }
          });
        }
        for (const id of resolve(spec.show)) {
          if (!appearAt.has(id)) appearAt.set(id, start);
        }
        for (const track of spec.tracks ?? []) {
          const ids = resolve(track.parts);
          const t0 = track.start ?? 0.6;
          const t1 = track.end ?? t0 + 2;
          if (!(t1 > t0) || t0 < 0) throw new Error(`track needs 0 <= start < end (got ${t0}..${t1})`);
          animationEnd = Math.max(animationEnd, t1);
          const to = track.to ?? ZERO;
          const pose = track.pose ? { axis: normalize(track.pose.axis), pivot: track.pose.pivot, from: track.pose.angle, to: track.pose.to ?? track.pose.angle, toAxis: normalize(track.pose.toAxis ?? track.pose.axis) } : undefined;
          let pivot = track.rotate?.pivot;
          if (track.rotate && !pivot) pivot = boundsOf(ids, parts, new Map()).centre;
          ids.forEach((id, order) => {
            const delay = (track.stagger ?? 0) * order;
            const from = track.from ?? lastOffset.get(id) ?? ZERO;
            const path = [from, ...(track.via ?? []), to];
            const list = tracks.get(id) ?? [];
            if (list.length && list[list.length - 1].t1 > start + t0 + delay + 1e-9) throw new Error(`tracks for part "${id}" overlap in time`);
            let rotate: Rotation | undefined = track.rotate
              ? { axis: normalize(track.rotate.axis), angle: track.rotate.angle, pivot: pivot!, ...(track.rotate.swing ? { swing: track.rotate.swing } : {}) } : undefined;
            if (track.screw) {
              const travel = sub(to, from);
              if (length(travel) < 1e-6) throw new Error(`screw track for "${id}" needs "from" to differ from "to"`);
              // Each screw turns about its own axis: the travel direction through its own centre.
              // The spin axis is the screw's own axis in its final pose: undo the group orientation the travel is seen in.
              const own = pose ? turnVector(travel, pose.toAxis, -pose.to) : travel;
              rotate = { axis: normalize(own), angle: -360 * track.screw.turns, pivot: parts.get(id)!.center };
            }
            list.push({ stepIndex: index, t0: start + t0 + delay, t1: start + t1 + delay, path, ease: track.ease ?? defaultEase, rotate, pose });
            tracks.set(id, list);
            lastOffset.set(id, to);
            // A part enters the shot just before its first move, not at the start of the step.
            if (!appearAt.has(id)) appearAt.set(id, start + Math.max(0, t0 + delay - APPEAR_LEAD));
            moved.add(id);
            stepOffsets.set(id, [...(stepOffsets.get(id) ?? []), ...path]);
            animationEnd = Math.max(animationEnd, t1 + delay);
          });
        }
      } catch (error) {
        throw new Error(`${where}: ${(error as Error).message}`);
      }

      let listed: string[]; let highlightIds: string[]; let previewIds: string[]; let keptIds: string[];
      try {
        previewIds = resolve(spec.preview);
        keptIds = resolve(spec.keep);
        listed = spec.parts ? resolve(spec.parts) : [...moved];
        highlightIds = spec.highlight ? resolve(spec.highlight) : [...moved];
        for (const c of spec.callouts ?? []) if (!parts.has(c.part)) throw new Error(`callout on unknown part "${c.part}"`);
        for (const n of spec.notes ?? []) if (!['caution', 'info', 'placeholder'].includes(n.type)) throw new Error(`unknown note type "${n.type}"`);
      } catch (error) {
        throw new Error(`${where}: ${(error as Error).message}`);
      }

      // Narration: measured audio when generated, otherwise an estimate so the tutorial still plays.
      const text = spec.narration?.[lang]?.trim() ?? '';
      const entry = audio?.steps?.[lang]?.[spec.id];
      const spoken = entry ? entry.duration : estimateDuration(text);
      const cues = entry ? entry.cues : makeCues(text, spoken);
      const duration = spec.duration ?? Math.max(2.5, animationEnd + 0.6, spoken ? spoken + pad : 0);
      if (!(duration > 0)) throw new Error(`${where}: duration must be positive`);

      // The camera frames the parts where they are at the start and the end of this step.
      for (const id of listed) if (!stepOffsets.has(id)) stepOffsets.set(id, [lastOffset.get(id) ?? ZERO]);
      let camera: { pose: CameraPose; orbitDeg: number };
      try {
        camera = resolveCamera(spec.camera, [...new Set([...listed, ...moved])], resolve, parts, stepOffsets, defaultFov);
      } catch (error) {
        throw new Error(`${where}: camera: ${(error as Error).message}`);
      }

      steps.push({
        index, chapterIndex, indexInChapter, sectionIndex: 0, partInSection: 0, sectionSize: 1, sectionFirst: index, sectionTitle: spec.title, id: spec.id, spec, start, end: start + duration, duration,
        listed, highlight: new Set(highlightIds), focus: new Set([...listed, ...highlightIds, ...keptIds]), preview: new Set(previewIds),
        camera: camera.pose, orbitDeg: camera.orbitDeg,
        cameraMoves: (spec.camera && 'moves' in spec.camera ? spec.camera.moves ?? [] : []).map((m) => ({ start: m.start, end: m.end, direction: normalize(m.direction), target: m.target, zoom: m.zoom ?? 1 })),
        cues: cues.map((c) => ({ start: start + c.start, end: start + c.end, text: c.text })),
        audio: entry ? { file: entry.file, duration: entry.duration } : undefined,
      });
      clock += duration;
    });
    if (steps.length === firstStep) throw new Error(`Chapter "${chapter.id}" has no steps`);
    // Sections: a step with `section` opens one; steps after it join it. Chapters that never use `section` get one per step.
    const grouped = chapter.steps.some((s) => s.section);
    let sectionIndex = -1;
    let sectionStart = firstStep;
    for (let i = firstStep; i < steps.length; i++) {
      if (!grouped || steps[i].spec.section || i === firstStep) { sectionIndex++; sectionStart = i; }
      const head = steps[sectionStart];
      Object.assign(steps[i], { sectionIndex, sectionFirst: sectionStart, partInSection: i - sectionStart, sectionTitle: head.spec.section ?? head.spec.title });
      for (let k = sectionStart; k <= i; k++) steps[k].sectionSize = i - sectionStart + 1;
    }
    chapters.push({ index: chapterIndex, id: chapter.id, spec: chapter, start: chapterStart, end: clock, firstStep, lastStep: steps.length - 1 });
  });

  // No step may open on an empty view. If nothing is on screen at a step's first frame, the parts that enter
  // first in that step are there from the start, waiting where their first move begins.
  for (const step of steps) {
    if (step.preview.size || step.spec.illustration) continue;
    // With everything else dimmed away completely, only the step's own parts count as being on screen.
    const solo = step.spec.dimOthers && step.spec.dimOpacity === 0;
    let occupied = false;
    for (const [id, t] of appearAt) {
      const gone = hideAt.get(id);
      if (t <= step.start && (gone === undefined || gone > step.start) && (!solo || step.focus.has(id))) { occupied = true; break; }
    }
    if (occupied) continue;
    let first = Infinity;
    for (const t of appearAt.values()) if (t > step.start && t < step.end) first = Math.min(first, t);
    for (const [id, t] of appearAt) if (t > step.start && t < step.end && t - first < 1e-6) appearAt.set(id, step.start);
  }

  return {
    lang, fps: data.fps, duration: clock, steps, chapters, parts, partIds: partList.map((p) => p.id),
    tracks, appearAt, hideAt, fadeFrom, cameraBlend: data.defaults?.cameraBlend ?? 1.0,
  };
}

// ---------- evaluate ----------

/** Seconds a part must stay still after a move before it counts as installed. */
const SETTLE = 0.8;

/** Has this part been installed by `time`? Used by the overall-progress model. Preview steps do not count. */
export function installedAt(tl: Timeline, id: string, time: number): 'pending' | 'moving' | 'done' {
  const appear = tl.appearAt.get(id);
  if (appear === undefined || time < appear) return 'pending';
  const list = tl.tracks.get(id);
  if (!list) return time - appear < 1.2 ? 'moving' : 'done';
  // A swing only rocks a fitted part to check a joint; it is not a move that fits the part.
  const fitting = list.filter((track) => !track.rotate?.swing);
  if (!fitting.length) return 'done';
  // The count must never go down (owner, 2026-11-19): a part is installed from the first moment it comes to rest, that is
  // 0.8 s after a move with no further move starting in that time, and it stays installed while it is later carried
  // along with its sub-assembly. A part that is set down to wait before being fitted therefore counts slightly early.
  for (let i = 0; i < fitting.length; i++) {
    const rest = fitting[i].t1 + SETTLE;
    const next = fitting[i + 1];
    if (!next || next.t0 >= rest) return time < rest ? 'moving' : 'done';
    if (time < next.t0) return 'moving';
  }
  return 'done';
}

export function stepIndexAt(tl: Timeline, time: number): number {
  let lo = 0; let hi = tl.steps.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tl.steps[mid].start <= time) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Rodrigues rotation of a vector about a unit axis, in degrees. */
function turnVector(v: Vec3, axis: Vec3, degrees: number): Vec3 {
  const a = (degrees * Math.PI) / 180; const c = Math.cos(a); const s = Math.sin(a);
  const dot = v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2];
  const cross: Vec3 = [axis[1] * v[2] - axis[2] * v[1], axis[2] * v[0] - axis[0] * v[2], axis[0] * v[1] - axis[1] * v[0]];
  return [0, 1, 2].map((i) => v[i] * c + cross[i] * s + axis[i] * dot * (1 - c)) as Vec3;
}

type Quat = [number, number, number, number];
const quatOf = (axis: Vec3, degrees: number): Quat => {
  const h = (degrees * Math.PI) / 360; const s = Math.sin(h);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)];
};

/** Shortest turn between two axis-angle orientations (quaternion slerp), returned as axis and degrees. */
function slerpTurn(axisA: Vec3, a: number, axisB: Vec3, b: number, u: number): { axis: Vec3; angle: number } {
  const p = quatOf(axisA, a); let q = quatOf(axisB, b);
  let dot = p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3];
  if (dot < 0) { q = q.map((x) => -x) as Quat; dot = -dot; }
  const theta = Math.acos(Math.min(1, dot));
  const wa = theta < 1e-6 ? 1 - u : Math.sin((1 - u) * theta) / Math.sin(theta);
  const wb = theta < 1e-6 ? u : Math.sin(u * theta) / Math.sin(theta);
  const m = p.map((x, i) => x * wa + q[i] * wb) as Quat;
  const s = Math.hypot(m[0], m[1], m[2]);
  if (s < 1e-9) return { axis: axisB, angle: 0 };
  return { axis: [m[0] / s, m[1] / s, m[2] / s], angle: (2 * Math.atan2(s, m[3]) * 180) / Math.PI };
}

function rotateAboutZ(v: Vec3, degrees: number): Vec3 {
  const a = (degrees * Math.PI) / 180; const c = Math.cos(a); const s = Math.sin(a);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
}

function poseOf(step: StepSpan, localTime: number): CameraPose {
  let { direction, target, distance } = step.camera;
  for (const move of step.cameraMoves) {
    if (localTime <= move.start) break;
    const u = EASE.inOutCubic(clamp01((localTime - move.start) / (move.end - move.start)));
    direction = normalize(lerp3(direction, move.direction, u));
    target = lerp3(target, move.target ?? step.camera.target, u);
    distance = lerp(distance, step.camera.distance * move.zoom, u);
  }
  if (step.orbitDeg) direction = rotateAboutZ(direction, step.orbitDeg * clamp01(localTime / step.duration));
  return { ...step.camera, direction, target, distance };
}

function cameraAt(tl: Timeline, stepIndex: number, localTime: number) {
  const step = tl.steps[stepIndex];
  let pose = poseOf(step, localTime);
  const blend = Math.min(tl.cameraBlend, step.duration * 0.5);
  // A chapter opens on a cut, and so does a preview of the finished result and the step after it (the whole
  // scene is replaced there): the first frame must already show the subject, also when paused on it.
  if (stepIndex > 0 && step.indexInChapter > 0 && !step.preview.size && !tl.steps[stepIndex - 1].preview.size && !step.spec.cameraCut && localTime < blend) {
    const previous = tl.steps[stepIndex - 1];
    const a = poseOf(previous, previous.duration);
    const u = EASE.inOutCubic(localTime / blend);
    pose = {
      target: lerp3(a.target, pose.target, u),
      // Blend direction and distance separately so the camera swings around the model instead of cutting through it.
      direction: normalize(lerp3(a.direction, pose.direction, u)),
      distance: lerp(a.distance, pose.distance, u),
      fov: lerp(a.fov, pose.fov, u),
    };
  }
  return { position: add(pose.target, scale(pose.direction, pose.distance)), target: pose.target, fov: pose.fov };
}

/** 这一步的 dimOthers 让零件剩多少不透明度（1 是不淡）。预览的那一步不淡别的零件。 */
function dimFactor(step: StepSpan, id: string): number {
  if (!step.spec.dimOthers || step.focus.has(id) || step.preview.has(id)) return 1;
  return step.spec.dimOpacity ?? DIM_OPACITY;
}

function partAt(tl: Timeline, id: string, time: number, step: StepSpan, localTime: number): PartState {
  if (step.preview.has(id)) {
    // A preview step shows the finished result: fade in and out at the ends, never as installed state.
    // The preview that opens a chapter is there from the first frame, so a paused chapter start is never empty.
    const fadeIn = step.indexInChapter === 0 ? 1 : lerp(0.6, 1, clamp01(localTime / 0.6));   // never from nothing
    const edge = Math.min(fadeIn, clamp01((step.duration - localTime) / 0.6));
    return { visible: edge > 0, opacity: edge, offset: ZERO, rotation: null, pose: null, highlight: 0 };
  }
  const appear = tl.appearAt.get(id);
  const hidden = tl.hideAt.get(id);
  if (appear === undefined || time < appear || (hidden !== undefined && time >= hidden)) {
    return { visible: false, opacity: 0, offset: ZERO, rotation: null, pose: null, highlight: 0 };
  }

  let offset: Vec3 = ZERO;
  let rotation: Rotation | null = null;
  let pose: Rotation | null = null;
  const list = tl.tracks.get(id);
  if (list) {
    // The last track that has started decides the pose; before the first one the part waits at its start.
    let current = list[0];
    for (const track of list) { if (track.t0 <= time) current = track; else break; }
    const u = EASE[current.ease](clamp01((time - current.t0) / (current.t1 - current.t0)));
    offset = alongPath(current.path, u);
    if (current.pose) {
      const { axis, toAxis, from, to, pivot } = current.pose;
      const same = axis[0] === toAxis[0] && axis[1] === toAxis[1] && axis[2] === toAxis[2];
      const turn = same ? { axis, angle: lerp(from, to, u) } : slerpTurn(axis, from, toAxis, to, u);
      if (Math.abs(turn.angle) > 1e-9) pose = { axis: turn.axis, pivot, angle: turn.angle };
    }
    if (current.rotate && u < 1) {
      // A swing rocks the part to +/- angle and back to rest; otherwise the part turns from angle to un-rotated.
      const linear = clamp01((time - current.t0) / (current.t1 - current.t0));
      const { swing, ...turn } = current.rotate;
      rotation = { ...turn, angle: swing ? turn.angle * Math.sin(2 * Math.PI * swing * linear) : turn.angle * (1 - u) };
    }
  }

  // New parts materialise from a visible base opacity so a paused step start already shows them.
  let opacity = lerp(0.6, 1, clamp01((time - appear) / APPEAR_SECONDS));
  const fading = tl.fadeFrom.get(id);
  if (fading !== undefined && hidden !== undefined && time > fading) opacity *= 1 - clamp01((time - fading) / (hidden - fading));
  // dimOthers：从上一步的淡法渐变到这一步的淡法。连着几步都藏起同一个零件时它一直不出来，不在两步之间闪一下。
  const before = step.index > 0 ? dimFactor(tl.steps[step.index - 1]!, id) : 1;
  const now = dimFactor(step, id);
  if (before !== 1 || now !== 1) opacity *= lerp(before, now, EASE.inOutCubic(clamp01(localTime / DIM_SECONDS)));
  const highlight = step.highlight.has(id)
    ? Math.min(clamp01(localTime / HIGHLIGHT_IN), clamp01((step.duration - localTime) / HIGHLIGHT_OUT))
    : 0;
  return { visible: true, opacity, offset, rotation, pose, highlight };
}

export function stateAt(tl: Timeline, rawTime: number): FrameState {
  const time = Math.min(Math.max(rawTime, 0), tl.duration);
  const stepIndex = stepIndexAt(tl, time);
  const step = tl.steps[stepIndex];
  const localTime = time - step.start;
  const parts = new Map<string, PartState>();
  for (const id of tl.partIds) parts.set(id, partAt(tl, id, time, step, localTime));
  const cue = step.cues.find((c) => time >= c.start && time < c.end)?.text ?? null;
  const wires = new Map<string, number>();
  for (const wire of step.spec.wires ?? []) {
    const t0 = wire.start ?? 0.5; const t1 = wire.end ?? Math.max(t0 + 0.1, step.duration - 1);
    // 过了 until 就不再画（同一根线换成另一种摆法时用）；retract 期间从末端缩回起点（把线拿起来重新摆）。
    const gone = wire.until !== undefined && localTime >= wire.until;
    const drawn = EASE.inOutCubic(clamp01((localTime - t0) / (t1 - t0)));
    const kept = wire.retract ? 1 - EASE.inOutCubic(clamp01((localTime - wire.retract[0]) / (wire.retract[1] - wire.retract[0]))) : 1;
    wires.set(wire.id, gone ? 0 : drawn * kept);
  }
  return { time, stepIndex, localTime, parts, camera: cameraAt(tl, stepIndex, localTime), cue, wires };
}

/** Frame-exact time for the video exporter: frame i is always i / fps. */
export const frameTime = (tl: Timeline, frame: number) => frame / tl.fps;
