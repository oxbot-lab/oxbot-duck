import { readFileSync } from 'node:fs';
// 写入音频板（src/modules/audioBoard/flow.ts 的 surveyBoard、writeBoard），用内存里的假盘。
// 假盘照 2026-11-20 在 Mac 的 Chrome 157 上看到的样子：写文件先写 NNN.MP3.crswap 再换成正式的，
// 写出的文件和建的文件夹旁边会多一个 macOS 的 ._ 文件（appleDouble）。

import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BoardDir, BoardFile, BoardPlan, BoardTrack, BoardWritable, WriteProgress } from '../../src/modules/audioBoard/flow';
import { BOARD_BYTES, BoardWriteError, estimateSeconds, surveyBoard, writeBoard } from '../../src/modules/audioBoard/flow';
import { clearWriter, startWriting, useAudioWriter, verifyFactoryPack, writerHold } from '../../src/modules/audioBoard/store';
import { FOLDER_NAME, fileNameOf, TRACKS, trackUrl } from '../../src/modules/sound/tracks';

interface Disk {
  /** 像 macOS 那样给写出的文件和新建的文件夹配一个 ._ 文件 */
  appleDouble: boolean;
  /** 写进去的第一个字节被改掉（模拟坏盘） */
  corrupt: boolean;
  /** 写过的文件，按顺序 */
  writes: string[];
  /** 写这个文件时盘不见了（拔掉了） */
  failWrite?: string;
}

const notFound = (name: string) => new DOMException(name, 'NotFoundError');

class FakeFile implements BoardFile {
  readonly kind = 'file' as const;
  constructor(
    readonly name: string,
    public data: Uint8Array,
    private readonly parent: FakeDir,
  ) {}

  async getFile() {
    const data = this.data;
    return { size: data.length, arrayBuffer: async () => data.slice().buffer };
  }

  async createWritable(): Promise<BoardWritable> {
    const { parent, name } = this;
    const disk = parent.disk;
    const swap = `${name}.crswap`;
    parent.children.set(swap, new FakeFile(swap, new Uint8Array(), parent));
    const chunks: Uint8Array[] = [];
    return {
      write: async (data) => {
        if (disk.failWrite === name) {
          throw notFound(name);
        }
        chunks.push(data.slice());
      },
      close: async () => {
        const data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
          data.set(c, at);
          at += c.length;
        }
        if (disk.corrupt && data.length > 0) {
          data[0] = data[0]! ^ 0xff;
        }
        this.data = data;
        parent.children.delete(swap);
        disk.writes.push(name);
        if (disk.appleDouble) {
          parent.children.set(`._${name}`, new FakeFile(`._${name}`, new Uint8Array(4096), parent));
        }
      },
      abort: async () => void parent.children.delete(swap),
    };
  }
}

class FakeDir implements BoardDir {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, FakeFile | FakeDir>();
  constructor(
    readonly name: string,
    readonly disk: Disk,
    private readonly parent: FakeDir | null = null,
  ) {}

  async *entries(): AsyncIterable<[string, FakeFile | FakeDir]> {
    yield* [...this.children];
  }

  async getDirectoryHandle(name: string, { create = false } = {}): Promise<FakeDir> {
    const found = this.children.get(name);
    if (found instanceof FakeDir) {
      return found;
    }
    if (found || !create) {
      throw notFound(name);
    }
    const dir = new FakeDir(name, this.disk, this);
    this.children.set(name, dir);
    if (this.disk.appleDouble) {
      this.children.set(`._${name}`, new FakeFile(`._${name}`, new Uint8Array(4096), this));
    }
    return dir;
  }

  async getFileHandle(name: string, { create = false } = {}): Promise<FakeFile> {
    const found = this.children.get(name);
    if (found instanceof FakeFile) {
      return found;
    }
    if (found || !create) {
      throw notFound(name);
    }
    const file = new FakeFile(name, new Uint8Array(), this);
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name: string, { recursive = false } = {}): Promise<void> {
    const found = this.children.get(name);
    if (!found) {
      throw notFound(name);
    }
    if (found instanceof FakeDir && found.children.size > 0 && !recursive) {
      throw new DOMException(name, 'InvalidModificationError');
    }
    this.children.delete(name);
  }

  /** 盘上所有东西的路径，文件夹以 / 结尾 */
  listing(prefix = ''): string[] {
    return [...this.children].flatMap(([name, e]) => (e instanceof FakeDir ? [`${prefix}${name}/`, ...e.listing(`${prefix}${name}/`)] : [`${prefix}${name}`])).sort();
  }

  get root(): FakeDir {
    return this.parent ? this.parent.root : this;
  }
}

/** 按路径造一块盘：'01/001.MP3' 这样的键，值是内容（数字是大小） */
function board(files: Record<string, Uint8Array | number> = {}, { name = 'YX9100', appleDouble = true, corrupt = false } = {}) {
  const disk: Disk = { appleDouble: false, corrupt, writes: [] };
  const root = new FakeDir(name, disk);
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = (dir.children.get(part) as FakeDir | undefined) ?? (dir.children.set(part, new FakeDir(part, disk, dir)).get(part) as FakeDir);
    }
    const data = typeof content === 'number' ? new Uint8Array(content) : content;
    dir.children.set(parts.at(-1)!, new FakeFile(parts.at(-1)!, data, dir));
  }
  disk.appleDouble = appleDouble;
  return { root, disk };
}

/** 三首小声音，内容各不相同 */
const TRACK_SET: BoardTrack[] = [1, 2, 3].map((n) => ({ track: n, file: fileNameOf(n), data: new Uint8Array(100 + n).fill(n) }));
const SPECS = TRACK_SET.map((t) => ({ track: t.track, file: t.file, bytes: t.data.length }));

async function survey(root: FakeDir): Promise<BoardPlan> {
  return surveyBoard(root, '01', SPECS);
}

describe('看盘', () => {
  test('出厂的盘：根目录的声音和 ._ 文件要删，.fseventsd 不管', async () => {
    const { root } = board({ '.fseventsd/no_log': 0, '001.mp3': 1000, '002.mp3': 1200, '._001.mp3': 4096 });
    const plan = await survey(root);
    expect(plan).toEqual({ dirName: 'YX9100', folder: '01', problem: null, remove: ['001.mp3', '002.mp3', '._001.mp3'], unknown: [], present: [], bytes: 6296 });
  });

  test('01 里大小对的算已经有；多的、大小不对的删；别的编号文件夹整个删', async () => {
    const { root } = board({ '01/001.MP3': TRACK_SET[0]!.data, '01/002.MP3': 5, '01/011.MP3': 9, '02/001.MP3': 7 });
    const plan = await survey(root);
    expect(plan.problem).toBeNull();
    expect(plan.present).toEqual([1]);
    expect([...plan.remove].sort()).toEqual(['01/002.MP3', '01/011.MP3', '02/']);
  });

  test('有不认识的东西：一样都不动，列出来', async () => {
    const { root } = board({ 'notes.docx': 10, 'Photos/a.jpg': 10, '01/readme.docx': 3, '001.mp3': 10 });
    const plan = await survey(root);
    expect(plan.problem).toBe('unknown');
    expect([...plan.unknown].sort()).toEqual(['01/readme.docx', 'Photos/', 'notes.docx']);
  });

  test('选成了 01 文件夹、东西比 4 MB 还多：不写', async () => {
    expect((await survey(board({ '001.MP3': 10 }, { name: '01' }).root)).problem).toBe('pickedFolder');
    expect((await survey(board({ 'big.mp3': BOARD_BYTES + 1 }).root)).problem).toBe('tooBig');
  });

  test('手册的配置文件（根目录的 txt）留着', async () => {
    const plan = await survey(board({ '9100.txt': 6 }).root);
    expect(plan.problem).toBeNull();
    expect(plan.remove).toEqual([]);
  });
});

describe('写盘', () => {
  test('出厂的盘：删旧的，写进 01，删掉 ._ 和 .crswap，读回一致', async () => {
    const { root } = board({ '.fseventsd/no_log': 0, '001.mp3': 1000, '._001.mp3': 4096 });
    const phases = new Set<string>();
    let last: WriteProgress | null = null;
    const result = await writeBoard(root, await survey(root), TRACK_SET, {
      onProgress: (p) => {
        phases.add(p.phase);
        last = p;
      },
    });
    expect(result).toEqual({ written: 3, skipped: 0, removed: 2, cleaned: 4 }); // ._01 和三个 ._NNN.MP3
    expect(root.listing()).toEqual(['.fseventsd/', '.fseventsd/no_log', '01/', '01/001.MP3', '01/002.MP3', '01/003.MP3']);
    const folder = root.children.get('01') as FakeDir;
    for (const t of TRACK_SET) {
      expect((folder.children.get(t.file) as FakeFile).data).toEqual(t.data);
    }
    expect([...phases]).toEqual(['remove', 'write', 'verify', 'clean']);
    expect(last).toMatchObject({ phase: 'clean', bytesDone: 306, bytesTotal: 306 });
  });

  test('再写一次：一样的跳过，不重写', async () => {
    const { root, disk } = board();
    await writeBoard(root, await survey(root), TRACK_SET);
    const writes = disk.writes.length;
    const plan = await survey(root);
    expect(plan.present).toEqual([1, 2, 3]);
    expect(plan.remove).toEqual([]);
    expect(await writeBoard(root, plan, TRACK_SET)).toEqual({ written: 0, skipped: 3, removed: 0, cleaned: 0 });
    expect(disk.writes.length).toBe(writes);
  });

  test('大小一样、内容不一样的那首重写', async () => {
    const wrong = new Uint8Array(101).fill(9);
    const { root, disk } = board({ '01/001.MP3': wrong, '01/002.MP3': TRACK_SET[1]!.data, '01/003.MP3': TRACK_SET[2]!.data }, { appleDouble: false });
    expect(await writeBoard(root, await survey(root), TRACK_SET)).toMatchObject({ written: 1, skipped: 2 });
    expect(disk.writes).toEqual(['001.MP3']);
  });

  test('有问题的打算：不写', async () => {
    const { root, disk } = board({ 'notes.docx': 10 });
    await expect(writeBoard(root, await survey(root), TRACK_SET)).rejects.toMatchObject({ code: 'problem' });
    expect(disk.writes).toEqual([]);
    expect(root.listing()).toEqual(['notes.docx']);
  });

  test('读回不一样：报是第几首', async () => {
    const { root } = board({}, { corrupt: true });
    const error = await writeBoard(root, await survey(root), TRACK_SET).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BoardWriteError);
    expect(error).toMatchObject({ code: 'mismatch', track: 1 });
  });

  test('停止：写完手上这一首就停，剩下的不写', async () => {
    const { root, disk } = board({}, { appleDouble: false });
    const abort = new AbortController();
    const run = writeBoard(root, await survey(root), TRACK_SET, {
      signal: abort.signal,
      onProgress: (p) => {
        if (p.phase === 'write' && p.done === 1) {
          abort.abort();
        }
      },
    });
    await expect(run).rejects.toMatchObject({ code: 'cancelled' });
    expect(disk.writes).toEqual(['001.MP3']);
  });

  test('写到一半出错：放弃这个文件的 .crswap', async () => {
    const { root, disk } = board({}, { appleDouble: false });
    disk.failWrite = '001.MP3';
    await expect(writeBoard(root, await survey(root), TRACK_SET)).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(root.listing()).toEqual(['01/', '01/001.MP3']);
  });
});

test('估计时间：95 首都写约 9 分钟；已经有的不算', () => {
  const all = estimateSeconds({ remove: [], present: [] }, TRACKS);
  expect(all).toBeGreaterThan(500);
  expect(all).toBeLessThan(590);
  expect(estimateSeconds({ remove: [], present: TRACKS.map((t) => t.track) }, TRACKS)).toBe(0);
});

describe('写这件事（store.ts）：选的盘在页面里，正在写、写完的结果在这里', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    clearWriter();
  });

  /** 随页面带的声音：大小和曲目表一样；release 之前一直不回，好看"正在写"的样子 */
  function serveTracks(fail = false) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal('fetch', async (url: string) => {
      await gate;
      const t = TRACKS.find((x) => trackUrl(x) === url)!;
      return { ok: !fail, status: fail ? 404 : 200, arrayBuffer: async () => fail ? new ArrayBuffer(0) : Uint8Array.from(readFileSync(new URL("../../public/sounds/" + fileNameOf(t.track), import.meta.url))).buffer };
    });
    return () => release();
  }

  async function picked() {
    const { root } = board();
    const plan = await surveyBoard(root, FOLDER_NAME, TRACKS.map((t) => ({ track: t.track, file: fileNameOf(t.track), bytes: t.bytes })));
    return { root, plan, estimate: 0 };
  }

  test('写的时候占住这一页、结果清不掉；写完放开，结果留到看完', async () => {
    const release = serveTracks();
    const writing = startWriting(await picked());
    expect(writerHold.get()).toEqual({ busy: true });
    clearWriter(); // 离开这一页时会调：正在写就不动
    expect(useAudioWriter.getState().running).not.toBeNull();
    release();
    expect(await writing).toBe('done');
    expect(writerHold.get()).toBeNull();
    expect(useAudioWriter.getState().result).toMatchObject({ written: TRACKS.length });
    clearWriter();
    expect(useAudioWriter.getState()).toEqual({ running: null, result: null, error: null });
  });

  test('声音没下载下来：盘上没动，页面拿着的打算还能用', async () => {
    serveTracks(true)();
    expect(await startWriting(await picked())).toBe('again');
    expect(useAudioWriter.getState()).toMatchObject({ running: null, error: { code: 'download', partial: false } });
    expect(writerHold.get()).toBeNull();
  });

  test('打算有问题：不写', async () => {
    const { root } = board({ 'notes/a.txt': 1 });
    const plan = await surveyBoard(root, FOLDER_NAME, TRACKS.map((t) => ({ track: t.track, file: fileNameOf(t.track), bytes: t.bytes })));
    expect(plan.problem).not.toBeNull();
    expect(await startWriting({ root, plan, estimate: 0 })).toBe('again');
    expect(useAudioWriter.getState().running).toBeNull();
  });
});

test('工位重新选盘：全部原件验收通过，同样大小的错音频拒绝', async () => {
  const { root } = board({}, { appleDouble: false });
  const folder = await root.getDirectoryHandle('01', { create: true });
  for (const track of TRACKS) {
    const file = fileNameOf(track.track);
    const target = await (await folder.getFileHandle(file, { create: true })).createWritable();
    await target.write(new Uint8Array(readFileSync(new URL('../../public/sounds/' + file, import.meta.url))));
    await target.close();
  }
  for await (const [name] of folder.entries()) {
    if (name.startsWith('._')) await folder.removeEntry(name);
  }
  const picked = { root, estimate: 0, plan: await survey(root) };
  await expect(verifyFactoryPack(picked)).resolves.toBeUndefined();
  const output = await (await folder.getFileHandle('015.MP3')).createWritable();
  await output.write(new Uint8Array(TRACKS[14]!.bytes));
  await output.close();
  for await (const [name] of folder.entries()) {
    if (name.startsWith('._')) await folder.removeEntry(name);
  }
  await expect(verifyFactoryPack(picked)).rejects.toMatchObject({ code: 'mismatch', track: 15 });
});
