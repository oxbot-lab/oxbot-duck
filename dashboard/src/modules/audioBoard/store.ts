// 写入音频板这件事：正在写、写完的结果。放在仓库里：写一遍要一分钟左右，写的时候连上或断开机器鸭，进度都还在；
// 写的时候占住这一页（index.ts 的 hold），不能切走、不能断开机器鸭，免得写了一半没人看着、盘被拔掉。
// 选的盘、看盘得到的打算是页面上的草稿，在页面里（AudioBoardPage.tsx）：离开这一页就不留，回来要重新选盘、重新看，
// 不会照着旧的打算去写已经换过、改过的盘。
// 步骤在 flow.ts（surveyBoard、writeBoard）；这里接浏览器：选文件夹（showDirectoryPicker）、下载随页面带的声音。
// 写哪几首、文件叫什么由声音模块的曲目表定（它放的也是这几首）。

import { create } from 'zustand';
import type { ScreenHold } from '../types';
import type { BoardDir, BoardPlan, BoardTrack, WriteProgress, WriteResult } from './flow';
import { BoardWriteError, estimateSeconds, surveyBoard, writeBoard } from './flow';
import { FOLDER_NAME, fileNameOf, TRACKS, trackUrl } from '../sound';

/**
 * 出错的原因：
 * denied：Chrome 没给写权限；gone：盘不见了（拔掉了、推出了）；full：盘满了；download：随页面带的声音下载不下来；
 * mismatch：读回来不一样；other：别的（detail 里是原文）
 */
export type WriterError = 'denied' | 'gone' | 'full' | 'download' | 'mismatch' | 'other';

/** partial：已经开始写了，盘上可能是写了一半的样子 */
export interface WriterFailure {
  code: WriterError;
  detail: string;
  track: number | null;
  partial: boolean;
}

/** 选好、看过的盘：页面拿着，开始写的时候交进来 */
export interface PickedBoard {
  root: BoardDir;
  plan: BoardPlan;
  /** 估计要几秒（按 plan） */
  estimate: number;
}

interface WriterState {
  /** 正在写：进度；stopping 是用户点了停止，等手上这一首写完 */
  running: { progress: WriteProgress | null; stopping: boolean } | null;
  result: (WriteResult & { seconds: number }) | null;
  /** 写的时候出的错（选盘、看盘的错在页面里） */
  error: WriterFailure | null;
}

const initial: WriterState = { running: null, result: null, error: null };

export const useAudioWriter = create<WriterState>()(() => initial);

let abort: AbortController | null = null;

/** Chrome 的选文件夹和权限（标准的 DOM 类型里没有） */
interface PickerWindow {
  showDirectoryPicker?(options: { id?: string; mode?: 'read' | 'readwrite' }): Promise<unknown>;
}
interface PermissionHandle {
  queryPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
}

/** 这个浏览器能不能写 U 盘：电脑上的 Chrome、Edge 能；安卓、Safari、Firefox 不能 */
export const canWriteBoard = (): boolean => typeof (globalThis as PickerWindow).showDirectoryPicker === 'function';

function errorOf(error: unknown, partial = false): WriterFailure {
  const name = error instanceof Error ? error.name : '';
  const base = { detail: String(error), track: null, partial };
  if (error instanceof BoardWriteError && error.code === 'mismatch') {
    return { ...base, code: 'mismatch', track: error.track };
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { ...base, code: 'denied' };
  }
  if (name === 'NotFoundError' || name === 'InvalidStateError' || name === 'NotReadableError') {
    return { ...base, code: 'gone' };
  }
  if (name === 'QuotaExceededError') {
    return { ...base, code: 'full' };
  }
  return { ...base, code: 'other' };
}

/**
 * 选盘（要在点击里调用），看里面有什么。取消了是 null；开始看盘时调 surveying（页面显示"正在看"）。
 * 正在写的时候不选
 */
export async function pickBoard(surveying: () => void): Promise<{ board: PickedBoard } | { error: WriterFailure } | null> {
  const picker = (globalThis as PickerWindow).showDirectoryPicker;
  if (!picker || useAudioWriter.getState().running) {
    return null;
  }
  let picked: unknown;
  try {
    // id 让 Chrome 下次从同一个地方开始选
    picked = await picker.call(globalThis, { id: 'yx9100', mode: 'readwrite' });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return null; // 用户取消了
    }
    return { error: errorOf(error) };
  }
  surveying();
  try {
    const handle = picked as PermissionHandle;
    if ((await handle.queryPermission?.({ mode: 'readwrite' })) !== 'granted' && (await handle.requestPermission?.({ mode: 'readwrite' })) !== 'granted') {
      return { error: { code: 'denied', detail: '', track: null, partial: false } };
    }
    const root = picked as BoardDir;
    const plan = await surveyBoard(root, FOLDER_NAME, TRACKS.map((t) => ({ track: t.track, file: fileNameOf(t.track), bytes: t.bytes })));
    return { board: { root, plan, estimate: estimateSeconds(plan, TRACKS) } };
  } catch (error) {
    return { error: errorOf(error) };
  }
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 重新挂载并选盘后，只读验收，不修补缺少或损坏的曲目。 */
export async function verifyFactoryPack(board: PickedBoard): Promise<void> {
  const plan = await surveyBoard(board.root, FOLDER_NAME, TRACKS.map((t) => ({ ...t, file: fileNameOf(t.track) })));
  if (plan.problem || plan.remove.length || plan.present.length !== TRACKS.length) throw new BoardWriteError('mismatch');
  const folder = await board.root.getDirectoryHandle(FOLDER_NAME);
  for (const track of TRACKS) {
    const handle = await folder.getFileHandle(fileNameOf(track.track));
    const data = new Uint8Array(await (await handle.getFile()).arrayBuffer());
    if (await sha256(data) !== track.sha256) throw new BoardWriteError('mismatch', track.track);
  }
}

async function download(): Promise<BoardTrack[]> {
  return Promise.all(
    TRACKS.map(async (t) => {
      const response = await fetch(trackUrl(t));
      const data = new Uint8Array(await response.arrayBuffer());
      if (!response.ok || data.length !== t.bytes) {
        throw Object.assign(new Error(`${fileNameOf(t.track)}: HTTP ${response.status}, ${data.length} B`), { name: 'DownloadError' });
      }
      if (await sha256(data) !== t.sha256) {
        throw Object.assign(new Error(fileNameOf(t.track)), { name: 'DownloadError' });
      }
      return { track: t.track, file: fileNameOf(t.track), data };
    }),
  );
}

/**
 * 写完、停了、出错以后，页面拿着的打算还能不能用：
 * done 写完了，打算用完了；again 盘上没动（声音没下载下来），打算还能用；repick 盘上可能写了一半，要重新看
 */
export type WriteEnd = 'done' | 'again' | 'repick';

/** 照看好的打算写盘 */
export async function startWriting(board: PickedBoard): Promise<WriteEnd> {
  if (useAudioWriter.getState().running || board.plan.problem) {
    return 'again';
  }
  const controller = new AbortController();
  abort = controller;
  useAudioWriter.setState({ running: { progress: null, stopping: false }, result: null, error: null });
  const t0 = performance.now();
  try {
    let tracks: BoardTrack[];
    try {
      tracks = await download();
    } catch (error) {
      useAudioWriter.setState({ running: null, error: { code: 'download', detail: String(error), track: null, partial: false } });
      return 'again';
    }
    const result = await writeBoard(board.root, board.plan, tracks, {
      signal: controller.signal,
      onProgress: (progress) => useAudioWriter.setState((s) => (s.running ? { running: { ...s.running, progress } } : s)),
    });
    useAudioWriter.setState({ running: null, result: { ...result, seconds: (performance.now() - t0) / 1000 } });
    return 'done';
  } catch (error) {
    // 停止和出错都要重新看盘：盘上是写了一半的样子，要重新看一遍才知道
    const stopped = error instanceof BoardWriteError && error.code === 'cancelled';
    useAudioWriter.setState({ running: null, error: stopped ? null : errorOf(error, true) });
    return 'repick';
  } finally {
    abort = null;
  }
}

/** 写完手上这一首就停 */
export function stopWriting(): void {
  if (abort) {
    abort.abort();
    useAudioWriter.setState((s) => (s.running ? { running: { ...s.running, stopping: true } } : s));
  }
}

/** 写完的结果、写的时候出的错：看完了（"再写一次"）、或者离开这一页时清掉。正在写的时候不动 */
export function clearWriter(): void {
  if (!useAudioWriter.getState().running) {
    useAudioWriter.setState(initial);
  }
}

/** 外壳问：正在写就占住这一页（不能切走、不能断开机器鸭），写完才放开 */
export const writerHold: ScreenHold = {
  get: () => (useAudioWriter.getState().running ? { busy: true } : null),
  subscribe: (listener) => useAudioWriter.subscribe(listener),
  release: clearWriter,
};
