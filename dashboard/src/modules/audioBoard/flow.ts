// 写入音频板的步骤：看盘（surveyBoard）、写盘（writeBoard）。音频板（YX9100-16P）从机器鸭上拔下来、USB 插电脑，
// 是一个 4 MB 的 FAT12 U 盘。页面经 Chrome 的 showDirectoryPicker 拿到盘的根目录，把声音写进 01 文件夹。
// 写什么由调用的人给（声音模块的曲目表），这里只管盘。
// 2026-11-20 在 Mac 上的 Chrome 157 和真板上试过：
// - Chrome 让选 U 盘的根目录；写出来读回一致；
// - Chrome 先写 NNN.MP3.crswap 再改名；写出的文件带"从哪个网站下载"的扩展属性，FAT 存不下，macOS 就在旁边建
//   ._NNN.MP3（文件夹也有 ._01）。手册说盘里有隐藏文件可能放错，所以写完删掉这些（网页删得掉）；
// - 这块板写得慢：Chrome 每个文件约 4.8 秒，外加约 16 KB/s。

/** 盘上的一个文件：只用到的几样（浏览器的 FileSystemFileHandle 有这些，测试用内存里的假盘） */
export interface BoardFile {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<{ readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  createWritable(): Promise<BoardWritable>;
}

export interface BoardWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** 盘上的一个文件夹（浏览器的 FileSystemDirectoryHandle） */
export interface BoardDir {
  readonly kind: 'directory';
  readonly name: string;
  entries(): AsyncIterable<[string, BoardFile | BoardDir]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<BoardDir>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<BoardFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/** 音频板的容量：盘上的东西加起来比这还大，就不是音频板 */
export const BOARD_BYTES = 4 * 1024 * 1024;

/** 要写进去的一首：01 文件夹里的文件名和内容 */
export interface BoardTrack {
  track: number;
  file: string;
  data: Uint8Array;
}

/**
 * 看过盘以后的打算。problem 不是 null 就不写：
 * - pickedFolder：选的是 01 这样的编号文件夹，不是整个盘；
 * - unknown：有不认识的文件或文件夹（多半选错了地方），一样都不动；
 * - tooBig：盘上的东西比音频板的 4 MB 还大。
 */
export interface BoardPlan {
  dirName: string;
  /** 声音放在哪个文件夹（01） */
  folder: string;
  problem: 'pickedFolder' | 'unknown' | 'tooBig' | null;
  /** 要删的，路径相对盘的根目录，文件夹以 / 结尾：根目录的旧声音、别的编号文件夹、01 里多出来的、隐藏文件 */
  remove: string[];
  /** 不认识的（problem 是 unknown 时列给用户看） */
  unknown: string[];
  /** 01 里已经有、大小也对的几首：写的时候读出来比，一样就跳过 */
  present: number[];
  /** 盘上文件加起来的字节数 */
  bytes: number;
}

/** 系统自己建的，不用管（macOS 一挂载就建 .fseventsd，删不掉） */
const SYSTEM_DIRS = new Set(['.fseventsd', '.Spotlight-V100', '.Trashes', '.TemporaryItems', 'System Volume Information']);
const isHidden = (name: string) => name.startsWith('._') || name.endsWith('.crswap') || name === '.DS_Store';
const isAudio = (name: string) => /\.(mp3|wav)$/i.test(name);
const isNumbered = (name: string) => /^\d{2}$/.test(name);

async function fileSize(file: BoardFile): Promise<number> {
  return (await file.getFile()).size;
}

/** 看盘里有什么，定下要删什么、哪几首可能已经写好了。不改盘 */
export async function surveyBoard(root: BoardDir, folder: string, tracks: readonly { track: number; file: string; bytes: number }[]): Promise<BoardPlan> {
  const plan: BoardPlan = { dirName: root.name, folder, problem: null, remove: [], unknown: [], present: [], bytes: 0 };
  if (isNumbered(root.name)) {
    plan.problem = 'pickedFolder';
    return plan;
  }
  const wanted = new Map(tracks.map((t) => [t.file, t]));
  for await (const [name, entry] of root.entries()) {
    if (entry.kind === 'directory') {
      if (SYSTEM_DIRS.has(name)) {
        continue;
      }
      if (!isNumbered(name)) {
        plan.unknown.push(`${name}/`);
        continue;
      }
      // 编号文件夹：里面只能是声音和隐藏文件
      const inside: [string, BoardFile][] = [];
      let strange = false;
      for await (const [child, handle] of entry.entries()) {
        if (handle.kind === 'file' && (isAudio(child) || isHidden(child))) {
          inside.push([child, handle]);
        } else {
          plan.unknown.push(`${name}/${child}${handle.kind === 'directory' ? '/' : ''}`);
          strange = true;
        }
      }
      if (strange) {
        continue;
      }
      if (name !== folder) {
        for (const [, handle] of inside) {
          plan.bytes += await fileSize(handle);
        }
        plan.remove.push(`${name}/`);
        continue;
      }
      for (const [child, handle] of inside) {
        const size = await fileSize(handle);
        plan.bytes += size;
        const want = wanted.get(child);
        if (want && size === want.bytes) {
          plan.present.push(want.track);
        } else {
          plan.remove.push(`${name}/${child}`);
        }
      }
    } else if (isHidden(name) || isAudio(name)) {
      plan.bytes += await fileSize(entry);
      plan.remove.push(name);
    } else if (/\.txt$/i.test(name)) {
      // 手册 5.2 的配置文件（按键模式、音量、地址），留着
      plan.bytes += await fileSize(entry);
    } else {
      plan.unknown.push(name);
    }
  }
  plan.present.sort((a, b) => a - b);
  if (plan.unknown.length > 0) {
    plan.problem = 'unknown';
  } else if (plan.bytes > BOARD_BYTES) {
    plan.problem = 'tooBig';
  }
  return plan;
}

/** 按 2026-11-20 实测估计写入要几秒：每个文件 4.8 秒，外加 16 KB/s；删一样 0.6 秒 */
export function estimateSeconds(plan: Pick<BoardPlan, 'remove' | 'present'>, tracks: readonly { track: number; bytes: number }[]): number {
  const toWrite = tracks.filter((t) => !plan.present.includes(t.track));
  return toWrite.reduce((s, t) => s + 4.8 + t.bytes / 16384, 0) + plan.remove.length * 0.6;
}

export type WritePhase = 'remove' | 'write' | 'verify' | 'clean';

export interface WriteProgress {
  phase: WritePhase;
  /** 这一步做完几样、一共几样 */
  done: number;
  total: number;
  /** 正在写或核对的第几首 */
  track: number | null;
  /** 写声音的字节进度（跳过的也算） */
  bytesDone: number;
  bytesTotal: number;
}

export interface WriteResult {
  written: number;
  /** 盘上已经一模一样、没重写的 */
  skipped: number;
  removed: number;
  /** 写完删掉的隐藏文件（._ 和 .crswap） */
  cleaned: number;
}

export class BoardWriteError extends Error {
  constructor(
    readonly code: 'problem' | 'mismatch' | 'cancelled',
    readonly track: number | null = null,
  ) {
    super(code === 'mismatch' ? `track ${track} reads back different` : code);
    this.name = 'BoardWriteError';
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

async function readAll(file: BoardFile): Promise<Uint8Array> {
  return new Uint8Array(await (await file.getFile()).arrayBuffer());
}

async function removePath(root: BoardDir, path: string): Promise<void> {
  const parts = path.replace(/\/$/, '').split('/');
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part);
  }
  await dir.removeEntry(parts.at(-1)!, { recursive: path.endsWith('/') });
}

/** 删掉一个文件夹里的 ._ 和 .crswap，返回删了几个 */
async function removeHiddenIn(dir: BoardDir): Promise<number> {
  const doomed: string[] = [];
  for await (const [name, entry] of dir.entries()) {
    if (entry.kind === 'file' && isHidden(name)) {
      doomed.push(name);
    }
  }
  for (const name of doomed) {
    await dir.removeEntry(name);
  }
  return doomed.length;
}

export interface WriteOptions {
  onProgress?(progress: WriteProgress): void;
  /** 停止：写完手上这一首就停 */
  signal?: AbortSignal;
}

/**
 * 照 surveyBoard 的打算写盘：删旧的，把每一首写进 01（已经一样的跳过），读回核对，最后删掉隐藏文件。
 * 中途出错或停止，盘上是写了一半的样子；再来一次会跳过已经写好的。
 */
export async function writeBoard(root: BoardDir, plan: BoardPlan, tracks: readonly BoardTrack[], { onProgress, signal }: WriteOptions = {}): Promise<WriteResult> {
  if (plan.problem) {
    throw new BoardWriteError('problem');
  }
  const bytesTotal = tracks.reduce((s, t) => s + t.data.length, 0);
  let bytesDone = 0;
  const report = (phase: WritePhase, done: number, total: number, track: number | null = null) =>
    onProgress?.({ phase, done, total, track, bytesDone, bytesTotal });
  const checkStop = () => {
    if (signal?.aborted) {
      throw new BoardWriteError('cancelled');
    }
  };

  for (const [i, path] of plan.remove.entries()) {
    report('remove', i, plan.remove.length);
    checkStop();
    await removePath(root, path);
  }

  const folder = await root.getDirectoryHandle(plan.folder, { create: true });
  const written: BoardTrack[] = [];
  let skipped = 0;
  for (const [i, t] of tracks.entries()) {
    report('write', i, tracks.length, t.track);
    checkStop();
    if (plan.present.includes(t.track) && same(await readAll(await folder.getFileHandle(t.file)), t.data)) {
      skipped += 1;
    } else {
      const writable = await (await folder.getFileHandle(t.file, { create: true })).createWritable();
      try {
        await writable.write(t.data);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
      written.push(t);
    }
    bytesDone += t.data.length;
  }
  report('write', tracks.length, tracks.length);

  for (const [i, t] of written.entries()) {
    report('verify', i, written.length, t.track);
    if (!same(await readAll(await folder.getFileHandle(t.file)), t.data)) {
      throw new BoardWriteError('mismatch', t.track);
    }
  }

  report('clean', 0, 1);
  const cleaned = (await removeHiddenIn(root)) + (await removeHiddenIn(folder));
  report('clean', 1, 1);
  return { written: written.length, skipped, removed: plan.remove.length, cleaned };
}
