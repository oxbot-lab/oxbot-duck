// 慢的事的进度：MODELS（装模型时的擦除）和 CALIBRATE（采样）回复开头的 12 个字节，同一种格式。
// 偏移 0 是版本（各命令自己的），1 状态，2 失败的原因（Why 里的编号，只有失败时有），3 是哪一件（命令自己说），
// 4 u32 做了多少，8 u32 一共多少（单位命令自己说）。
// 等它做完：隔一会儿再读那条命令，直到偏移 1 不是"进行中"。

import { Reader } from './bytes';
import { ProtocolError } from './errors';

export const PROGRESS_BYTES = 12;

/** 偏移 1 */
export const ProgressState = { NONE: 0, RUNNING: 1, DONE: 2, FAILED: 3 } as const;

/** 键名和值与 duck-onboard tools/servo_bridge.py 的 decode_progress() 一样 */
export interface Progress {
  /** ProgressState */
  state: number;
  /** 失败的原因（Why 里的编号）；没失败是 0 */
  why: number;
  /** 是哪一件：MODELS 是在装的位置，CALIBRATE 是采样的种类 */
  which: number;
  done: number;
  total: number;
}

export function decodeProgress(bytes: Uint8Array): Progress {
  if (bytes.length < PROGRESS_BYTES) {
    throw new ProtocolError(`reply is ${bytes.length} bytes, shorter than the progress head`);
  }
  const r = new Reader(bytes);
  return { state: r.u8(1), why: r.u8(2), which: r.u8(3), done: r.u32(4), total: r.u32(8) };
}

export interface WaitOptions<T> {
  /** 回复里的进度在哪 */
  progress: (reply: T) => Progress;
  /** 隔多久读一次 */
  everyMs: number;
  sleep?: (ms: number) => Promise<void>;
  /** 每读到一次都交给它（还在进行的、最后那次都给） */
  seen?: (reply: T) => void;
  /** 每次读之前问一下：返回 true 就不读了（页面关了），结果是 null */
  stop?: () => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 等一件慢的事做完：first 是开始那一步（或者上一次读）的回复；还在进行就隔 everyMs 再 ask，直到不是"进行中"，
 * 返回最后那次回复（完成、失败、没有，看它的 progress）。给了 stop、它说停，返回 null。
 */
export function waitDone<T>(first: T, ask: () => Promise<T>, options: WaitOptions<T> & { stop?: undefined }): Promise<T>;
export function waitDone<T>(first: T, ask: () => Promise<T>, options: WaitOptions<T>): Promise<T | null>;
export async function waitDone<T>(first: T, ask: () => Promise<T>, options: WaitOptions<T>): Promise<T | null> {
  const sleep = options.sleep ?? defaultSleep;
  let reply = first;
  while (options.progress(reply).state === ProgressState.RUNNING) {
    await sleep(options.everyMs);
    if (options.stop?.()) {
      return null;
    }
    reply = await ask();
    options.seen?.(reply);
  }
  return reply;
}
