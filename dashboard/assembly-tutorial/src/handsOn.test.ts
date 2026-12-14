import { describe, expect, it } from 'vitest';
import type { HandsOnSpec } from './data/types';
import { candidatesFor, currentStage, demoStagesDone, demoStateAt, hiddenByStage, litBy, planIds } from './handsOn';

const l = (s: string) => ({ zh: s });
const spec: HandsOnSpec = {
  stages: [{ id: 'board', kind: 'board', title: l('Board') }, { id: 'servo', kind: 'servo', title: l('Servo') }],
  done: l('done'), next: l('next'),
  demo: [{ start: 5, state: 'idle' }, { start: 8, state: 'connected' }, { start: 20, state: 'hidden' }],
};

describe('hands-on steps', () => {
  it('waits for the board first, then for the servo', () => {
    expect(currentStage(spec, { connected: false, scanned: false, found: [] })).toBe(0);
    expect(currentStage(spec, { connected: true, scanned: false, found: [] })).toBe(1);
    expect(currentStage(spec, { connected: true, scanned: true, found: [32] })).toBe(2);
    expect(currentStage(spec, { connected: true, scanned: true, found: [1, 32] })).toBe(1);
    // The board unplugged again: back to the first stage, whatever was found before.
    expect(currentStage(spec, { connected: false, scanned: true, found: [1] })).toBe(0);
  });

  it('hands out IDs one servo at a time and does not go back when the bus goes quiet', () => {
    const leg: HandsOnSpec = { stages: [10, 11, 12].map((target) => ({ id: `id${target}`, kind: 'assign' as const, target, title: l(String(target)) })), done: l('d'), next: l('n') };
    const on = (found: number[]) => ({ connected: true, scanned: true, found });
    expect(currentStage(leg, on([32]))).toBe(0);
    expect(candidatesFor(leg, 0, [32], [])).toEqual([32]);
    expect(currentStage(leg, on([10]))).toBe(1);
    expect(candidatesFor(leg, 1, [10], [])).toEqual([]);
    expect(candidatesFor(leg, 1, [1, 10], [])).toEqual([1]);
    expect(currentStage(leg, on([10, 11]))).toBe(2);
    // Battery unplugged to add the next cable: nothing answers, but the two servos already done stay done.
    expect(currentStage(leg, on([]), [], 2)).toBe(2);
    expect(currentStage(leg, on([10, 11, 12]), [], 2)).toBe(3);
  });

  it('picks the demo state for a time in the step', () => {
    expect(demoStateAt(spec, 2)).toBeNull();
    expect(demoStateAt(spec, 6)).toEqual({ state: 'idle', since: 1 });
    expect(demoStateAt(spec, 9.5)).toEqual({ state: 'connected', since: 1.5 });
    expect(demoStateAt(spec, 25)).toBeNull();
    expect(demoStateAt(undefined, 3)).toBeNull();
  });
});

describe('which servo to number next', () => {
  it('takes the servo that is not accounted for, whatever ID it carries', () => {
    // First servo of the right leg, already carrying a robot ID from earlier use.
    expect(planIds([32], [], [10, 11, 12, 13, 14])).toEqual({ set: 0, next: 10, candidates: [32] });
    expect(planIds([10], [], [10, 11, 12, 13, 14])).toEqual({ set: 1, next: 11, candidates: [] });
    // A factory servo, and one that happens to carry a later ID of the same leg.
    expect(planIds([1, 10], [], [10, 11, 12, 13, 14])).toEqual({ set: 1, next: 11, candidates: [1] });
    expect(planIds([10, 12], [], [10, 11, 12, 13, 14])).toEqual({ set: 1, next: 11, candidates: [12] });
    // Left leg: the right leg's servos are still on the bus and are left alone.
    expect(planIds([10, 11, 12, 13, 14, 1], [10, 11, 12, 13, 14], [20, 21, 22, 23, 24])).toEqual({ set: 0, next: 20, candidates: [1] });
    expect(planIds([10, 11, 12, 13, 14], [], [10, 11, 12, 13, 14])).toEqual({ set: 5, next: null, candidates: [] });
  });
});

describe('green lights', () => {
  const lit: HandsOnSpec = {
    stages: [{ id: 'board', kind: 'board', title: l('Board'), lights: { wires: ['usb'] } },
      { id: 'servo', kind: 'servo', title: l('Servo'), lights: { wires: ['w10'], parts: ['rightUpperYawServo'] } }],
    done: l('done'), next: l('next'),
    demo: [{ start: 5, state: 'idle' }, { start: 8, state: 'connected' }, { start: 12, state: 'found' }, { start: 20, state: 'hidden' }],
  };
  it('lights what the finished stages name', () => {
    expect([...litBy(lit, 0).wires]).toEqual([]);
    expect([...litBy(lit, 1).wires]).toEqual(['usb']);
    expect([...litBy(lit, 2).wires]).toEqual(['usb', 'w10']);
    expect([...litBy(lit, 2).parts]).toEqual(['rightUpperYawServo']);
  });
  it('follows the scripted demo in the video and stays lit after the panel goes', () => {
    expect(demoStagesDone(lit, 6)).toBe(0);
    expect(demoStagesDone(lit, 9)).toBe(1);
    expect(demoStagesDone(lit, 13)).toBe(2);
    expect(demoStagesDone(lit, 30)).toBe(2);
  });
});

describe('a new chain (left leg, neck)', () => {
  const left: HandsOnSpec = { stages: [20, 21].map((target) => ({ id: `id${target}`, kind: 'assign' as const, target, title: l(String(target)) })), done: l('d'), next: l('n') };
  it('numbers a servo that carries an ID already used on the previous chain', () => {
    // The right leg (10-14) is unplugged; the first left servo happens to carry 12 from earlier use.
    expect(candidatesFor(left, 0, [12], [])).toEqual([12]);
    expect(currentStage(left, { connected: true, scanned: true, found: [12] })).toBe(0);
    expect(currentStage(left, { connected: true, scanned: true, found: [20] })).toBe(1);
    // The next one carries 10.
    expect(candidatesFor(left, 1, [10, 20], [])).toEqual([10]);
  });
});

describe('IDs first, wiring afterwards', () => {
  const leg: HandsOnSpec = {
    stages: [
      { id: 'id10', kind: 'assign', target: 10, solo: true, title: l('10') },
      { id: 'id11', kind: 'assign', target: 11, solo: true, freshChain: true, title: l('11') },
      { id: 'wire', kind: 'chain', ids: [10, 11], title: l('wire') },
    ],
    done: l('d'), next: l('n'),
  };
  const on = (found: number[]) => ({ connected: true, scanned: true, found });
  it('sets each servo on its own, then waits for all of them together', () => {
    expect(currentStage(leg, on([33]))).toBe(0);
    expect(candidatesFor(leg, 0, [33], [])).toEqual([33]);
    expect(currentStage(leg, on([10]))).toBe(1);
    // The cable is moved to the next servo, which happens to carry 10 as well: still a candidate.
    expect(candidatesFor(leg, 1, [10], [])).toEqual([10]);
    expect(currentStage(leg, on([11]), [], 1)).toBe(2);
    expect(currentStage(leg, on([11]), [], 2)).toBe(2);        // only one of the two answers: keep checking
    expect(currentStage(leg, on([10, 11]), [], 2)).toBe(3);
  });
  it('is finished at once when everything is already set and wired', () => {
    expect(currentStage(leg, on([10, 11]))).toBe(3);
    expect(currentStage(leg, on([10, 11, 20]))).toBe(0);       // something else on the bus: not this leg alone
  });
  it('shows a probe only on its own stage', () => {
    const spec: HandsOnSpec = { stages: [{ id: 'a', kind: 'assign', target: 11, solo: true, title: l('a'), showParts: ['aux/Probe11*'], hideParts: ['aux/AIOHang*'] }, { id: 'b', kind: 'chain', ids: [11], title: l('b') }], done: l('d'), next: l('n') };
    expect(hiddenByStage(spec, 0, 'aux/Probe11Plug')).toBe(false);
    expect(hiddenByStage(spec, 0, 'aux/AIOHangLong')).toBe(true);
    expect(hiddenByStage(spec, 1, 'aux/Probe11Plug')).toBe(true);
    expect(hiddenByStage(spec, 1, 'aux/AIOHangLong')).toBe(false);
  });
});

describe('a wiring check with no ID stages (all fifteen)', () => {
  const ids = [10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 30, 31, 32, 33, 34];
  const spec = { stages: [{ id: 'wire', kind: 'chain', ids, title: { zh: '' } }], done: { zh: '' } } as unknown as HandsOnSpec;
  it('waits until every listed ID answers', () => {
    expect(currentStage(spec, { connected: true, scanned: true, found: [] })).toBe(0);
    expect(currentStage(spec, { connected: true, scanned: true, found: ids.slice(0, 14) })).toBe(0);
    expect(currentStage(spec, { connected: true, scanned: true, found: ids })).toBe(1);
    expect(currentStage(spec, { connected: false, scanned: true, found: ids })).toBe(0);
  });
});

describe('calibration stages (chapter 6)', () => {
  const spec = { stages: [
    { id: 'level', kind: 'calImu', imuStep: 'level', title: { zh: '' } },
    { id: 'nose', kind: 'calImu', imuStep: 'nose', title: { zh: '' } },
    { id: 'save', kind: 'calSave', kinds: 2, title: { zh: '' } },
  ], done: { zh: '' } } as unknown as HandsOnSpec;
  const at = (cal: { preview: number; poses: number; saved: number }, reached = 0) => currentStage(spec, { connected: true, scanned: false, found: [], cal }, [], reached);
  it('follows what the board reports, and stays done after saving clears the preview', () => {
    expect(at({ preview: 0, poses: 0, saved: 0 })).toBe(0);
    expect(at({ preview: 0, poses: 1, saved: 0 })).toBe(1);
    expect(at({ preview: 2, poses: 3, saved: 0 })).toBe(2);
    expect(at({ preview: 0, poses: 0, saved: 2 })).toBe(3);
    expect(at({ preview: 0, poses: 0, saved: 0 }, 2)).toBe(2);
  });
});
