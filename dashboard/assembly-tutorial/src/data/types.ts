// Shape of tutorial/oxbot-duck.tutorial.json — the single dataset behind both the web tutorial and the video.
// All vectors are in the CAD frame of 总装.FCStd: millimetres, X forward, Y left, Z up.

/** The tutorial is Chinese only (owner 2026-11-26: the English version was removed). */
export type Lang = 'zh';
export const LANGS: Lang[] = ['zh'];
export type L10n = Record<Lang, string>;
export type Vec3 = [number, number, number];

export type StepMode = 'assembly3d' | 'guide' | 'wiring';
/** draft = sequence derived from CAD, not checked on hardware; placeholder = content still to be written. */
export type StepStatus = 'draft' | 'placeholder' | 'verified';
export type EaseName = 'linear' | 'inOutCubic' | 'outCubic' | 'inCubic' | 'outBack';

/**
 * Part reference. One of:
 *   "RightFoot"        a ComponentID from parts.generated.json
 *   "@rightAnkle"      a named group from `groups`
 *   "module:legs"      every part of a module (legs | body | head)
 *   "role:servo"       every part with a role (printed | servo | bearing | fastener | electronics | hardware)
 *   "prefix:right"     every part whose id starts with the text (case-insensitive)
 * A leading "-" removes the matches from what the list has collected so far, e.g. ["module:legs", "-@legCovers"].
 */
export type PartRef = string;

export interface RotationSpec {
  /** Rotation axis in the CAD frame. */
  axis: Vec3;
  /** Degrees at the start of the track; the part ends un-rotated. */
  angle: number;
  /** Point the rotation turns about. Default: centre of the track's parts in their final pose. */
  pivot?: Vec3;
  /** Rock the part instead: this many full swings to +/- angle and back to rest over the track. */
  swing?: number;
}

export interface TrackSpec {
  parts: PartRef[];
  /** Offset from the final assembled pose at the start. Omitted = wherever an earlier track left the parts. */
  from?: Vec3;
  /** Optional intermediate offsets, passed in order. */
  via?: Vec3[];
  /** Offset at the end. Omitted = [0,0,0], i.e. the final assembled pose. */
  to?: Vec3;
  rotate?: RotationSpec;
  /**
   * Drive the parts in like screws: each part spins about its own axis (the direction of travel,
   * through its own centre) by this many turns while it moves. Needs `from` to differ from `to`.
   */
  screw?: { turns: number };
  /**
   * Hold the parts turned about a pivot while they move (a sub-assembly lying flat on the table, being flipped
   * or stood up). `angle` is the angle at the start, `to` at the end (default: the same angle). The end angle
   * is kept until the part's next track; a part's last track must end at 0. Combines with `screw`/`rotate`.
   */
  pose?: { axis: Vec3; pivot: Vec3; angle: number; to?: number; /** Axis of the end orientation when it differs from `axis` (the turn then takes the shortest way). */ toAxis?: Vec3 };
  /** Seconds from the start of the step. Defaults: 0.6 and start + 2. */
  start?: number;
  end?: number;
  ease?: EaseName;
  /** Start each listed part this many seconds after the previous one (parts dropping in one by one). */
  stagger?: number;
}

export type CameraSpec =
  | { position: Vec3; target: Vec3; fov?: number; orbitDeg?: number }
  | {
      /** Frame these parts (including where their tracks start). */
      fit: PartRef[];
      /** Direction from the target towards the camera. */
      direction?: Vec3;
      /** >1 leaves room around the parts. */
      margin?: number;
      fov?: number;
      /** Turn the camera about the vertical axis by this many degrees over the step. */
      orbitDeg?: number;
      /** Later changes of direction within the step, in order. */
      moves?: CameraMove[];
    };

/** A change of viewing direction part-way through a step, so each thing is shown from where it is easiest to see. */
export interface CameraMove {
  /** Seconds into the step. */
  start: number;
  end: number;
  /** New direction from the target towards the camera. */
  direction: Vec3;
  /** Look at this point instead (CAD frame). Omitted = the step's normal target. */
  target?: Vec3;
  /** Distance as a multiple of the step's normal distance: 0.3 is a close-up. Omitted = 1. */
  zoom?: number;
}

export interface NoteSpec {
  type: 'caution' | 'info' | 'placeholder';
  text: L10n;
}

export interface CalloutSpec {
  part: string;
  text: L10n | string;
  /** Move the label away from the part's centre (CAD mm), e.g. to the rim of a tray so it does not cover the contents. */
  offset?: Vec3;
  /** Seconds into the step at which the label appears. Default: from the start. */
  start?: number;
  /** Seconds into the step at which the label goes away again. Default: stays to the end of the step. */
  end?: number;
  /** Count up in the label, e.g. "× 1" to "× 15": the number replaces {n} in the text between start and end (seconds into the step). */
  counter?: { from: number; to: number; start: number; end: number };
}

/** A highlight box drawn around a feature being described, with an optional label. */
export interface MarkerSpec {
  /** The box follows this part while it moves. Omit for a box fixed in space. */
  part?: string;
  /** Box corners in the CAD frame, for the part in its final pose: xmin, ymin, zmin, xmax, ymax, zmax. */
  box: [number, number, number, number, number, number];
  label?: L10n | string;
  /** Seconds into the step during which the marker is shown. Default: the whole step. */
  start?: number;
  end?: number;
}

export interface WireSpec {
  id: string;
  /** Polyline in the CAD frame, drawn progressively. */
  points: Vec3[];
  color?: string;
  /** Tube radius in mm. Default 0.9 (a jumper wire); a DuPont housing is about 1.27. */
  radius?: number;
  start?: number;
  end?: number;
  /** Seconds into the step after which the wire is no longer drawn. Default: until the step ends. */
  until?: number;
  /** Seconds into the step [from, to] during which the wire shrinks back to its first point (picked up to be laid again). */
  retract?: [number, number];
}

export interface StepSpec {
  id: string;
  title: L10n;
  /** Starts a new numbered section here; following steps without `section` belong to it. Default: every step is its own section. */
  section?: L10n;
  description: L10n;
  narration?: L10n;
  mode: StepMode;
  status: StepStatus;
  /** Parts listed in the instruction card. Default: the parts moved by `tracks`. */
  parts?: PartRef[];
  /** Parts that simply become visible in their current pose when the step starts. */
  show?: PartRef[];
  tracks?: TrackSpec[];
  /** Parts shown fully assembled for this step only, whatever has been installed so far (e.g. a look at the finished robot). */
  preview?: PartRef[];
  /** Parts that disappear when the step starts (props that are no longer on the table). */
  hide?: PartRef[];
  /** Parts that fade away during the step and stay gone afterwards. Times are seconds into the step. */
  fadeOut?: { parts: PartRef[]; start: number; end: number; /** Seconds between successive parts, to make them leave one by one. */ stagger?: number }[];
  /** Parts outlined in the accent colour. Default: the parts moved by `tracks`. */
  highlight?: PartRef[];
  /** Fade every part that is neither listed nor highlighted, to look inside the model. */
  dimOthers?: boolean;
  /** Opacity of the parts that are not in focus while `dimOthers` is on (default: a faint ghost). 0 hides them for the whole step. */
  dimOpacity?: number;
  /** Parts kept fully visible while `dimOthers` is on, without listing them in the card or outlining them. */
  keep?: PartRef[];
  camera?: CameraSpec;
  callouts?: CalloutSpec[];
  wires?: WireSpec[];
  markers?: MarkerSpec[];
  /** Robot servo IDs assigned in this step. Shows the built-in servo ID tool beside the step (web only). */
  servoIds?: number[];
  /** Hands-on part of the step: a checklist on the web page (playback waits at the end of the step), a scripted tool demo in the video. */
  handsOn?: HandsOnSpec;
  /** Start this step on a camera cut instead of gliding over from the previous step (use when the scene is rearranged at the start). */
  cameraCut?: boolean;
  /** Picture for guide steps. `layout: "full"` fills the view (for steps with no 3D content); default is a corner panel. */
  illustration?: { src: string; alt: L10n; layout?: 'panel' | 'full' };
  notes?: NoteSpec[];
  /** Seconds. Default: long enough for the animation and the narration. */
  duration?: number;
}

export type ToolDemoState = 'idle' | 'connect' | 'connected' | 'scanning' | 'found' | 'note' | 'hidden';

/**
 * One stage of the guided work area. Nothing is ticked by hand: the page waits and detects each stage itself.
 * board: done once the control board is detected on USB and its firmware answers.
 * servo: done once exactly one servo answers on the bus, whatever its current ID (the page keeps looking by itself).
 * chain: all the servos of this step wired together: done once exactly the step's IDs answer on the bus.
 * assign: the next servo of the chain. The page waits until it appears on the bus, offers to write `target` to it, and
 *   the stage is done once a servo answers on that ID.
 */
export interface HandsOnStage {
  id: string;
  /** calJoints / calImu / calSave: the built-in calibration of chapter 6 (joint zeros, the two IMU steps, saving). */
  kind: 'board' | 'servo' | 'assign' | 'chain' | 'calJoints' | 'calImu' | 'calSave' | 'imuLive' | 'jointLive' | 'allLive';
  /** calImu: which of the two poses this stage samples. */
  imuStep?: 'level' | 'nose';
  /** calSave: the kinds to store (CalKind bits: 1 joint zeros, 2 IMU mounting). */
  kinds?: number;
  /** assign: the robot ID this servo gets. */
  target?: number;
  /** assign: the servo is set on its own, with the longest cable plugged into it alone (IDs first, wiring afterwards).
   *  Done once that one servo answers on `target`. */
  solo?: boolean;
  /** Parts hidden while this stage is the current one (ids; a trailing * matches a prefix). */
  hideParts?: string[];
  /** Parts shown only while this stage is the current one. */
  showParts?: string[];
  /** chain: the IDs that must all answer. */
  ids?: number[];
  /** assign: this stage starts a new chain (the long cable is moved to another servo with the power off). Whatever then
   *  answers alone on the bus is the servo to number, whatever ID it carries; nothing is done before the bus has gone
   *  quiet once, so the servos of the previous chain are never touched. */
  freshChain?: boolean;
  title: L10n;
  detail?: L10n;
  /** What to do, in order, shown as a short list while the stage is open. */
  items?: L10n[];
  /** Seconds into the step where playback stops and waits until this stage has been detected; it then plays on by
   *  itself. Without it the step only waits at its end. */
  pauseAt?: number;
  /** Seconds into the step where the narrated animation shows this stage (camera on the cable, sockets marked). While the
   *  page waits for the learner on this stage, the view is parked at that moment. */
  showAt?: number;
  /** Web page only: the cable of this stage. While the stage is being worked on it is drawn as a translucent guide
   *  between the two marked sockets; it becomes solid (and green) once the stage has succeeded. Cables of later stages
   *  stay hidden. The video shows them at their scripted time. */
  reveal?: string[];
  /** Turned green in the 3D view once this stage has been detected: wire ids of the step and part ids. */
  lights?: { wires?: string[]; parts?: string[] };
}

export interface HandsOnSpec {
  stages: HandsOnStage[];
  /** Shown when every stage is done. */
  done: L10n;
  /** Label of the button that moves on to the next step. */
  next: L10n;
  /** Video only: what the simulated tool panel shows, by seconds into the step. */
  demo?: { start: number; state: ToolDemoState; /** note: the line the panel shows. */ text?: L10n; /** Stages finished from this moment on (for the green lights); default: derived from the state. */ stages?: number }[];
}

export interface ChapterSpec {
  id: string;
  title: L10n;
  summary: L10n;
  steps: StepSpec[];
}

export interface TutorialData {
  /** Parts that exist in the model but are not part of this build (e.g. optional electronics). They never appear. */
  excluded?: PartRef[];
  schema: 'oxbot-duck-tutorial/1';
  title: L10n;
  product: L10n;
  fps: number;
  defaults?: { stepPad?: number; cameraBlend?: number; ease?: EaseName; fov?: number };
  groups?: Record<string, PartRef[]>;
  partLabels?: Record<string, L10n>;
  chapters: ChapterSpec[];
}

export interface PartInfo {
  id: string;
  label: string;
  module: string;
  role: string;
  color: string;
  center: Vec3;
  /** xmin, ymin, zmin, xmax, ymax, zmax */
  bbox: [number, number, number, number, number, number];
}

export interface PartsFile {
  schema: string;
  parts: PartInfo[];
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface AudioEntry {
  file: string;
  duration: number;
  cues: Cue[];
}

export interface AudioManifest {
  schema: string;
  steps: Partial<Record<Lang, Record<string, AudioEntry>>>;
}
