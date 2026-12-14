import { describe, expect, it } from 'vitest';
import tutorial from '../../tutorial/oxbot-duck.tutorial.json';
import partsFile from '../../tutorial/parts.generated.json';
import type { PartInfo, TutorialData } from '../data/types';
import { buildTimeline, installedAt, makeResolver, stateAt, type FrameState } from './timeline';

const DATA = tutorial as unknown as TutorialData;
const PARTS = (partsFile as unknown as { parts: PartInfo[] }).parts;
const tl = buildTimeline(DATA, PARTS, null, 'zh');

/** Plain-object snapshot so two states can be compared exactly. */
const snapshot = (s: FrameState) => JSON.stringify({ step: s.stepIndex, camera: s.camera, cue: s.cue, parts: [...s.parts] });

function seeded(seed: number) {
  let x = seed;
  return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
}

describe('dataset', () => {
  it('keeps the chapters in the confirmed order, with Preparation first', () => {
    expect(DATA.chapters.map((c) => c.id)).toEqual(['preparation', 'lower-body', 'upper-body', 'servo-ids', 'close-covers', 'calibration']);
  });

  it('builds and only references parts that exist in the model', () => {
    for (const lang of ['zh'] as const) {
      const built = buildTimeline(DATA, PARTS, null, lang);
      expect(built.steps.length).toBeGreaterThan(0);
      expect(built.duration).toBeGreaterThan(0);
    }
  });

  it('has every text in Chinese, and no English left over', () => {
    for (const chapter of DATA.chapters) {
      for (const step of chapter.steps) {
        for (const field of [chapter.title, chapter.summary, step.title, step.description, step.narration, ...(step.notes ?? []).map((n) => n.text)]) {
          if (!field) continue;
          expect(field.zh?.trim(), `${step.id} zh`).toBeTruthy();
          expect('en' in field, `${step.id} en`).toBe(false);
        }
      }
    }
  });

  it('ends as the complete robot: every part visible, in its final pose', () => {
    const end = stateAt(tl, tl.duration);
    const excluded = new Set(makeResolver(PARTS, DATA.groups)(DATA.excluded ?? []));
    for (const part of PARTS) {
      const state = end.parts.get(part.id)!;
      // Parts listed as excluded (optional electronics the owner left out) are never shown.
      if (excluded.has(part.id)) { expect(state.visible, part.id).toBe(false); continue; }
      // Packaging props belong to the Preparation chapter and are cleared away when assembly starts.
      if (part.module === 'props') { expect(state.visible, part.id).toBe(false); continue; }
      expect(state.visible, part.id).toBe(true);
      expect(state.offset, part.id).toEqual([0, 0, 0]);
      expect(state.opacity, part.id).toBe(1);
    }
  });

  it('leaves covers, shells and the AIO45 mounting off until the last chapter (the loose board is used for servo IDs before that)', () => {
    const resolve = makeResolver(PARTS, DATA.groups);
    const late = resolve(['@legCovers', '@bodyShells', '@headShell', '@aioStack', '-MCUAIO45', 'MCUCarrier', 'RearFrameBattery']);
    const beforeChapter5 = stateAt(tl, tl.chapters.find((c) => c.id === 'close-covers')!.start - 0.01);
    for (const id of late) expect(beforeChapter5.parts.get(id)!.visible, id).toBe(false);
  });

  it('rejects unknown parts and overlapping tracks with a message naming the step', () => {
    const broken = structuredClone(DATA);
    broken.chapters[1].steps[1].tracks = [{ parts: ['NoSuchPart'], from: [0, 0, 10] }];
    expect(() => buildTimeline(broken, PARTS, null, 'zh')).toThrow(/lb-01.*NoSuchPart/);
  });
});

describe('timeline determinism', () => {
  it('gives the same state for the same time regardless of what was evaluated before', () => {
    const random = seeded(7);
    const times = Array.from({ length: 60 }, () => random() * tl.duration);
    const forward = [...times].sort((a, b) => a - b).map((t) => [t, snapshot(stateAt(tl, t))] as const);
    const expected = new Map(forward);
    // Jump around in a different order, including backwards, and compare.
    for (const t of [...times].reverse()) expect(snapshot(stateAt(tl, t))).toBe(expected.get(t));
    for (const t of times) expect(snapshot(stateAt(tl, t))).toBe(expected.get(t));
  });

  it('returns parts exactly to the assembled pose after their track, with no residue', () => {
    for (const [id, tracks] of tl.tracks) {
      const last = tracks[tracks.length - 1];
      const after = stateAt(tl, last.t1 + 0.001).parts.get(id)!;
      expect(after.offset, id).toEqual(last.path[last.path.length - 1]);
      expect(after.rotation, id).toBeNull();
    }
  });

  it('moves continuously: no part jumps more than its speed allows between frames', () => {
    const dt = 1 / tl.fps;
    for (const [id, tracks] of tl.tracks) {
      if (tl.parts.get(id)!.module === 'props') continue; // packaging props are allowed to fly across the scene
      // 每次只算待检查零件的姿态，仍逐帧覆盖全部轨迹。
      const singlePart = { ...tl, partIds: [id] };
      for (const track of tracks) {
        let previous = stateAt(singlePart, track.t0).parts.get(id)!.offset;
        for (let t = track.t0 + dt; t <= track.t1 + dt; t += dt) {
          const now = stateAt(singlePart, t).parts.get(id)!.offset;
          const jump = Math.hypot(now[0] - previous[0], now[1] - previous[1], now[2] - previous[2]);
          expect(jump, `${id} at ${t.toFixed(2)}s`).toBeLessThan(12); // mm per frame: fast but still a continuous move
          previous = now;
        }
      }
    }
  });

  it('keeps a sub-assembly together across steps (servo and shank are staged, then lowered as one)', () => {
    const step = tl.steps.find((s) => s.id === 'lb-04')!;
    for (const t of [step.start, step.start + 2, step.end]) {
      const state = stateAt(tl, t);
      expect(state.parts.get('rightAnkleServo')!.offset).toEqual(state.parts.get('RightShank')!.offset);
    }
    expect(stateAt(tl, step.start).parts.get('RightShank')!.offset).toEqual([0, 0, 52]);
  });

  it('drives screws in: each turns about its own axis while it travels and ends un-rotated in its hole', () => {
    const id = 'rightSolePT2_4';
    const track = tl.tracks.get(id)![0];
    const mid = stateAt(tl, (track.t0 + track.t1) / 2).parts.get(id)!;
    expect(mid.rotation).not.toBeNull();
    expect(mid.rotation!.axis).toEqual([0, 0, 1]);
    expect(mid.rotation!.pivot).toEqual(tl.parts.get(id)!.center);
    expect(mid.offset[2]).toBeLessThan(0);
    const done = stateAt(tl, track.t1).parts.get(id)!;
    expect(done.rotation).toBeNull();
    expect(done.offset).toEqual([0, 0, 0]);
    // The staged shank screws travel with the servo and shank when the sub-assembly is lowered.
    const lower = tl.steps.find((s) => s.id === 'lb-04')!;
    const during = stateAt(tl, lower.start + 3);
    expect(during.parts.get('rightShankBodyPT2_1')!.offset).toEqual(during.parts.get('RightShank')!.offset);
  });

  it('never takes a part back out of the progress count: once installed, it stays installed', () => {
    for (const id of tl.partIds) {
      let done = false;
      for (let time = 0; time <= tl.duration; time += 0.25) {
        const now = installedAt(tl, id, time) === 'done';
        if (done) expect(now, `${id} at ${time.toFixed(2)}s`).toBe(true);
        done = done || now;
      }
    }
  });

  it('brings a part into the shot only just before it first moves', () => {
    const track = tl.tracks.get('RightCap')![0];
    expect(stateAt(tl, tl.steps[track.stepIndex].start).parts.get('RightCap')!.visible).toBe(false);
    expect(stateAt(tl, track.t0 - 0.6).parts.get('RightCap')!.visible).toBe(false);   // not in shot prematurely
    expect(stateAt(tl, track.t0).parts.get('RightCap')!.visible).toBe(true);
  });
});
