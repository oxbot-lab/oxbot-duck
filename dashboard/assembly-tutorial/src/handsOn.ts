// Hands-on steps: the point where the web tutorial and the video part ways.
// On the web page the step has a guided work area. The learner does each stage on the real hardware and the page
// waits and detects it (board on USB, servo on the bus); nothing is ticked by hand, and playback waits at the end of
// the step until every stage has been detected. The video cannot be interacted with, so it shows a scripted demo.
import type { HandsOnSpec, HandsOnStage, ToolDemoState } from './data/types';

/** What the servo ID tool has detected (from servoid/bench). `found`: IDs answering on the bus, whatever they are. */
export interface BenchProgress { connected: boolean; scanned: boolean; found: number[]; /** Calibration (chapter 6): preview kinds ready, IMU poses sampled (bit 0 level, bit 1 nose down), kinds saved. */ cal?: { preview: number; poses: number; saved: number; checked?: boolean; jointsChecked?: boolean; allChecked?: boolean } }

/** Robot IDs this step hands out, in order (its `assign` stages). */
export const assignTargets = (spec: HandsOnSpec): number[] => spec.stages.filter((s) => s.kind === 'assign').map((s) => s.target!);

/**
 * Index of the stage the learner is on: the first one not detected yet (stages.length when all are).
 * `earlier`: IDs handed out in earlier steps. `reached`: how far this step has got before; assign stages do not go
 * back when the bus goes quiet (the battery is unplugged while the next cable is plugged in).
 */
export function currentStage(spec: HandsOnSpec, bench: BenchProgress, earlier: number[] = [], reached = 0): number {
  const targets = assignTargets(spec);
  const found = bench.found;
  const allThere = bench.connected && targets.length > 0 && found.length === targets.length && targets.every((id) => found.includes(id));
  // Everything already set and wired (done before, or on an earlier visit): nothing left to do in this step.
  // A wiring check names the IDs it expects itself (a step may have no ID stages at all, e.g. the check of all fifteen).
  const wired = (ids: number[] | undefined) => (ids?.length ? bench.connected && ids.every((id) => found.includes(id)) : allThere);
  const chains = spec.stages.filter((s) => s.kind === 'chain');
  if (chains.length > 0 && chains.every((s) => wired(s.ids)) && (allThere || targets.length === 0)) return spec.stages.length;
  const set = planIds(found, earlier, targets).set;
  let assign = 0;
  for (const [index, stage] of spec.stages.entries()) {
    let done: boolean;
    if (stage.kind === 'board') done = bench.connected;
    else if (stage.kind === 'servo') done = bench.connected && bench.scanned && found.length === 1;
    else if (stage.kind === 'chain') done = wired(stage.ids);
    else if (stage.kind === 'imuLive') done = index < reached || (bench.connected && Boolean(bench.cal?.checked));
    else if (stage.kind === 'jointLive') done = index < reached || (bench.connected && Boolean(bench.cal?.jointsChecked));
    else if (stage.kind === 'allLive') done = index < reached || (bench.connected && Boolean(bench.cal?.allChecked));
    else if (stage.kind === 'calJoints' || stage.kind === 'calImu' || stage.kind === 'calSave') {
      // Calibration stages: what the board reports, or what was reached before (a save clears the preview again).
      const cal = bench.cal ?? { preview: 0, poses: 0, saved: 0 };
      const now = stage.kind === 'calJoints' ? (cal.preview & 1) !== 0 || (cal.saved & 1) !== 0
        : stage.kind === 'calImu' ? (cal.saved & 2) !== 0 || (stage.imuStep === 'nose' ? (cal.poses & 2) !== 0 && (cal.preview & 2) !== 0 : (cal.poses & 1) !== 0)
        : (cal.saved & (stage.kinds ?? 0)) === (stage.kinds ?? 0) && (stage.kinds ?? 0) !== 0;
      done = index < reached || (bench.connected && now);
    }
    // A stage reached before stays done (the battery is off while the next cable goes in; the learner may also have
    // passed it by hand), whatever the bus says now.
    else if (stage.solo) { done = index < reached || (bench.connected && found.length === 1 && found[0] === stage.target); assign++; }
    else { done = index < reached || (bench.connected && assign < set); assign++; }
    if (!done) return index;
  }
  return spec.stages.length;
}

/** For an open assign stage: the servos on the bus that are not accounted for (the one to number, if exactly one). */
export function candidatesFor(spec: HandsOnSpec, stageIndex: number, found: number[], earlier: number[]): number[] {
  // Set on its own: whatever answers alone is the servo, whatever ID it carries.
  if (spec.stages[stageIndex].solo) return found.filter((id) => id !== spec.stages[stageIndex].target);
  const before = spec.stages.slice(0, stageIndex).filter((s) => s.kind === 'assign').map((s) => s.target!);
  const known = new Set([...earlier, ...before]);
  // A servo already answering on this stage's own ID is done, not a candidate: it is never written again.
  const own = spec.stages[stageIndex].target;
  return found.filter((id) => !known.has(id) && id !== own);
}

/** State of the scripted tool demo `local` seconds into the step, or null while it is not on screen. */
export function demoStateAt(spec: HandsOnSpec | undefined, local: number): { state: ToolDemoState; since: number; text?: HandsOnSpec['done'] } | null {
  let current: { state: ToolDemoState; since: number; text?: HandsOnSpec['done'] } | null = null;
  for (const entry of spec?.demo ?? []) {
    if (entry.start > local) break;
    current = entry.state === 'hidden' ? null : { state: entry.state, since: local - entry.start, ...(entry.text ? { text: entry.text } : {}) };
  }
  return current;
}

/** Stages the scripted video demo has got through `local` seconds into the step (the video's stand-in for detection). */
export function demoStagesDone(spec: HandsOnSpec, local: number): number {
  let state: ToolDemoState = 'hidden';
  for (const entry of spec.demo ?? []) {
    if (entry.start > local) break;
    if (entry.state !== 'hidden') state = entry.state;        // what was reached stays reached after the panel goes away
  }
  let done = 0;
  let scripted: number | undefined;
  for (const entry of spec.demo ?? []) { if (entry.start <= local && entry.stages !== undefined) scripted = entry.stages; }
  if (scripted !== undefined) return scripted;
  for (const stage of spec.stages) {
    const reached = stage.kind === 'board' ? state === 'connected' || state === 'scanning' || state === 'found' : state === 'found';
    if (!reached) break;
    done++;
  }
  return done;
}

/** Wires and parts to show in green: everything the finished stages name. */
export function litBy(spec: HandsOnSpec | undefined, done: number): { wires: Set<string>; parts: Set<string> } {
  const wires = new Set<string>(); const parts = new Set<string>();
  for (const stage of spec?.stages.slice(0, done) ?? []) {
    stage.lights?.wires?.forEach((id) => wires.add(id));
    stage.lights?.parts?.forEach((id) => parts.add(id));
  }
  return { wires, parts };
}

/** The parts (servos, not cables) the current stage asks for, and those of the stages still to come. */
export function stageTargets(spec: HandsOnSpec | undefined, done: number): { wanted: Set<string>; others: Set<string> } {
  const wanted = new Set<string>(); const others = new Set<string>();
  const stages = spec?.stages ?? [];
  const own = (stage: HandsOnStage) => (stage.kind === 'assign' ? (stage.lights?.parts ?? []).filter((id) => !id.startsWith('aux/')) : []);
  if (done < stages.length) own(stages[done]).forEach((id) => wanted.add(id));
  for (const stage of stages.slice(done + 1)) own(stage).forEach((id) => { if (!wanted.has(id)) others.add(id); });
  return { wanted, others };
}

/** Robot IDs handed out by the steps before `stepIndex` (those servos stay on the bus and are left alone). */
export function idsBefore(steps: { spec: { servoIds?: number[]; handsOn?: HandsOnSpec } }[], stepIndex: number): number[] {
  const ids = new Set<number>();
  for (const step of steps.slice(0, stepIndex)) {
    step.spec.servoIds?.forEach((id) => ids.add(id));
    if (step.spec.handsOn) assignTargets(step.spec.handsOn).forEach((id) => ids.add(id));
  }
  return [...ids];
}

/**
 * Which servo gets which ID next. Servos are added one at a time, in the order of `targets`.
 * `earlier`: IDs given in earlier steps (those servos stay on the bus). A servo counts as set when its target ID
 * answers and every target before it does too. Anything else on the bus is a candidate to be numbered, whatever ID
 * it carries now: a factory servo, or one numbered differently in earlier use.
 */
export function planIds(found: number[], earlier: number[], targets: number[]): { set: number; next: number | null; candidates: number[] } {
  let set = 0;
  while (set < targets.length && found.includes(targets[set])) set++;
  const known = new Set([...earlier, ...targets.slice(0, set)]);
  return { set, next: targets[set] ?? null, candidates: found.filter((id) => !known.has(id)) };
}

/**
 * Web page: the cables of the stages not yet done. The cable of the stage being worked on is drawn as a translucent
 * guide (`guide`), showing where it will run between the two marked sockets; those of later stages stay hidden.
 */
export function unrevealed(spec: HandsOnSpec | undefined, done: number): { guide: Set<string>; hidden: Set<string> } {
  const guide = new Set<string>(); const hidden = new Set<string>();
  (spec?.stages ?? []).forEach((stage, index) => {
    if (index < done) return;
    stage.reveal?.forEach((id) => (index === done ? guide : hidden).add(id));
  });
  return { guide, hidden };
}

const matches = (id: string, pattern: string) => (pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : id === pattern);

/** Stage-driven visibility: is this part hidden while `current` is the stage being worked on? */
export function hiddenByStage(spec: HandsOnSpec | undefined, current: number, id: string): boolean {
  if (!spec) return false;
  for (const [index, stage] of spec.stages.entries()) {
    if (index === current) { if (stage.hideParts?.some((p) => matches(id, p))) return true; }
    else if (stage.showParts?.some((p) => matches(id, p))) return true;
  }
  return false;
}
