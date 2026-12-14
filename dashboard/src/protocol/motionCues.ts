// 动作配音：每个位置上的动作，到了它的几个时刻，从这个时刻选的几段叫声里轮着放一段。
// 是板上的设置，不在模型文件里：随时能改，不用重装模型；跟着模型走（按网络的指纹存），模型装到别的位置配音跟过去，
// 位置上换了没设过的模型就不配音。
// SOUND（21）的子命令 04 读、05 加整张表保存（只在松力时），回复都是 226 字节：来源，然后 15 个位置 × 5 个时刻 × 3 个曲目号。
// 曲目号是出厂音库的（sounds/factory-v1.json），只能是叫声、不能是提示语音；一个时刻里不重复，不是 0 的排在前面。
// 逐字节的表在 duck-onboard docs/protocol.md 的 SOUND 一节。声音页和模型页（从模型库装完配上推荐的）都用这里。

import { ProtocolError } from './errors';
import { MODEL_SLOTS, WALK_SLOT } from './status';

/** 一个动作的五个时刻，按编号（duck-onboard motion_cue_moment_t）；键名和 onboard.py 的 decode_cues 一样 */
export const CUE_MOMENTS = ['start', 'mouth', 'done', 'hold', 'release'] as const;
export type CueMoment = (typeof CUE_MOMENTS)[number];
/** 一个时刻最多选几段叫声 */
export const CUE_TRACKS = 3;

/** 一个位置每个时刻选的叫声（曲目号，最多 CUE_TRACKS 个，没有 0）；空的是不配 */
export type Cues = Record<CueMoment, readonly number[]>;
export const NO_CUES: Cues = { start: [], mouth: [], done: [], hold: [], release: [] };

/** 回复偏移 0：动作的设置是从哪来的（和 SWITCHES 的一样）：没存过、存过的、存的坏了（当作没存过）、片外 Flash 读不了 */
export const CueSource = { DEFAULT: 0, SAVED: 1, DAMAGED: 2, NO_FLASH: 3 } as const;

export interface CueTable {
  source: number;
  /** 位置 0–14；位置 0 是走路模型、空位置都是不配 */
  cues: Cues[];
}

export const CUES_READ = 4;
export const CUES_SAVE = 5;
export const CUE_TABLE_BYTES = 1 + MODEL_SLOTS * CUE_MOMENTS.length * CUE_TRACKS;

/** 位置 slot 的时刻 i 那几个曲目号在表里从哪个字节起（偏移 0 是来源或子命令） */
const at = (slot: number, i: number) => 1 + CUE_TRACKS * (CUE_MOMENTS.length * slot + i);

export function decodeCues(bytes: Uint8Array): CueTable {
  if (bytes.length !== CUE_TABLE_BYTES) {
    throw new ProtocolError(`SOUND cue table is ${bytes.length} bytes, expected ${CUE_TABLE_BYTES}`);
  }
  const cues = Array.from({ length: MODEL_SLOTS }, (_, slot) => {
    const c: Cues = { ...NO_CUES };
    CUE_MOMENTS.forEach((m, i) => (c[m] = [...bytes.subarray(at(slot, i), at(slot, i) + CUE_TRACKS)].filter((t) => t !== 0)));
    return c;
  });
  return { source: bytes[0]!, cues };
}

export const cuesRequest = {
  read: (): Uint8Array => Uint8Array.of(CUES_READ),
  /** 整张表；每个时刻取前 CUE_TRACKS 个不是 0 的，走路模型那格不管给的是什么都发 0 */
  save: (cues: readonly Cues[]): Uint8Array => {
    const out = new Uint8Array(CUE_TABLE_BYTES);
    out[0] = CUES_SAVE;
    for (let slot = 0; slot < MODEL_SLOTS; ++slot) {
      CUE_MOMENTS.forEach((m, i) => {
        if (slot !== WALK_SLOT) {
          out.set((cues[slot]?.[m] ?? []).filter((t) => t !== 0).slice(0, CUE_TRACKS), at(slot, i));
        }
      });
    }
    return out;
  },
};

/** 一个位置的模型有哪几个时刻：开始、做完总有；张嘴的有"嘴闭上"；指令是按住的（walker_command_t 3）有按住、松开 */
export function cueMomentsOf(model: { command: number; mouth_steps: number }): CueMoment[] {
  return CUE_MOMENTS.filter(
    (m) => m === 'start' || m === 'done' || (m === 'mouth' && model.mouth_steps > 0) || ((m === 'hold' || m === 'release') && model.command === 3),
  );
}

/** 两份配音一样不一样（每个时刻的几段，按顺序） */
export const sameCues = (a: Cues, b: Cues): boolean => CUE_MOMENTS.every((m) => a[m].length === b[m].length && a[m].every((t, i) => t === b[m][i]));
