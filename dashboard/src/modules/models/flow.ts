// 把一个模型文件装进片外 Flash 的一个位置，步骤照 duck-onboard docs/protocol.md MODELS「上传的过程」，
// 和 tools/onboard.py model upload、duck-onboard web/js/models.js 的 installModel 一样：
// BEGIN（检查文件头、开始擦除）→ 每 0.1 秒 INFO 等擦完 → 按顺序 WRITE 每一页 → COMMIT（读回核对、自检）。
//
// 任何一步失败或者中途断电，这个位置都没有文件头，看起来是空的；再装一次就好。
//
// 哪一步没成，板子回的是失败（类别 + 原因），不再是"成功、回复里写着结果码"；
// 失败的回复不带位置信息。擦除是板子自己在后面做的，回复开头的进度（protocol/progress.ts）
// 说它做到哪了、没成的原因，和标定的采样是同一种等法。

import type { BoardReason } from '../../protocol/errors';
import { clearsSoon, reasonOf, ReplyError, TimeoutError } from '../../protocol/errors';
import { replyOf } from '../../protocol/commands';
import { ProgressState, waitDone } from '../../protocol/progress';
import type { ModelInfo } from './protocol';
import { MODEL_HEADER_BYTES, MODEL_PAGE, modelsRequest } from './protocol';

/**
 * 出错在哪一步：
 * - begin、write、commit：板子在这一步回了失败，reason 是它说的原因（上着力、这个位置不收这种模型、文件头不对、片外 Flash 出错……）；
 * - erase：擦除没成，reason 是进度里的原因；
 * - writeStuck：同一页一直写不进去（回复总丢，或者片外 Flash 一直忙），没有原因。
 */
export type ModelErrorCode = 'begin' | 'erase' | 'writeStuck' | 'write' | 'commit';

export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    readonly reason: BoardReason | null = null,
    readonly offset: number | null = null,
  ) {
    super(code);
    this.name = 'ModelError';
  }
}

export type InstallPhase = 'erase' | 'write' | 'commit';

/** 发一条 MODELS 请求，返回解好的回复 */
export type AskModels = (payload: Uint8Array, timeoutMs: number) => Promise<ModelInfo>;

export interface InstallOptions {
  onProgress?: (phase: InstallPhase, done: number, total: number) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** 这一步板子回了失败：记下是哪一步、为什么；别的错误（超时、连接断了）原样抛出 */
function failedAt(code: ModelErrorCode, error: unknown, offset: number | null = null): unknown {
  return error instanceof ReplyError ? new ModelError(code, reasonOf(error), offset) : error;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 装好以后返回 COMMIT 的回复：里面有这个位置的模型的自检误差；它能不能用在 STATUS 里 */
export async function installModel(ask: AskModels, slot: number, file: Uint8Array, options: InstallOptions = {}): Promise<ModelInfo> {
  const onProgress = options.onProgress ?? (() => {});
  const sleep = options.sleep ?? defaultSleep;
  let info: ModelInfo;
  try {
    info = await ask(modelsRequest.begin(slot, file.subarray(0, MODEL_HEADER_BYTES)), 1000);
  } catch (error) {
    throw failedAt('begin', error);
  }
  onProgress('erase', 0, 1);
  // 一个位置 4 个 64 KB 块，大约 1 秒
  info = await waitDone(info, () => ask(modelsRequest.read(slot), 500), {
    progress: (r) => r.progress,
    everyMs: 100,
    sleep,
    seen: (r) => onProgress('erase', r.progress.done, r.progress.total || 1),
  });
  if (info.progress.state !== ProgressState.DONE || info.upload_bytes === 0) {
    const why = info.progress.state === ProgressState.FAILED ? info.progress.why : 0;
    throw new ModelError('erase', why ? { status: replyOf(why), why } : null);
  }
  const payload = file.subarray(MODEL_HEADER_BYTES);
  for (let offset = 0; offset < payload.length; offset += MODEL_PAGE) {
    const page = modelsRequest.write(offset, payload.subarray(offset, offset + MODEL_PAGE));
    for (let tries = 0; ; tries++) {
      if (tries >= 100) {
        throw new ModelError('writeStuck');
      }
      try {
        info = await ask(page, 500);
        break;
      } catch (error) {
        if (error instanceof TimeoutError) {
          continue; // 回复丢了：同一页原样再发，板子回成功但不再写
        }
        if (clearsSoon(error)) {
          await sleep(20); // 片外 Flash 还在忙：等一下再写这一页
          continue;
        }
        throw failedAt('write', error, offset);
      }
    }
    onProgress('write', Math.min(offset + MODEL_PAGE, payload.length), payload.length);
  }
  onProgress('commit', 0, 1);
  // 板子把整个数据读回 SRAM 核对 CRC-32、跑自检以后才回复，0.1–0.3 秒
  try {
    return await ask(modelsRequest.commit(), 3000);
  } catch (error) {
    throw failedAt('commit', error);
  }
}
