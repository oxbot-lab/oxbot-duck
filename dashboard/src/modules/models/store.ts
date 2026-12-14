// 正在进行的安装和上一次安装的结果。放在仓库里而不是页面里：安装要几秒，用户切到别的页再回来，进度和结果还在。
// 板上各个位置装了什么不在这里，在 queries.ts（TanStack Query）。

import { create } from 'zustand';
import type { DuckConnection } from '../../services';
import type { BoardReason } from '../../protocol/errors';
import { ClosedError, reasonOf, ReplyError, TimeoutError } from '../../protocol/errors';
import type { InstallPhase, ModelErrorCode } from './flow';
import { installModel, ModelError } from './flow';
import { Op } from '../../protocol/commands';
import { decodeStatus } from '../../protocol/status';
import { CUE_MOMENTS, cuesRequest, decodeCues } from '../../protocol/motionCues';
import { decodeSwitches, switchesRequest } from '../../protocol/switches';
import { modelsRequest, WALK_SLOT } from './protocol';
import type { ActionKey, LibraryEntry, LibraryProblem } from './library';
import { checkLibraryFile, LIBRARY_CHANNELS, LIBRARY_CUES, libraryUrl } from './library';
import { askModels } from './queries';
import { boardOwner, claimBoard } from '../../services/board';

export interface ModelJob {
  title: string;
  /** 装到哪个位置 */
  slot: number;
  phase: InstallPhase;
  done: number;
  total: number;
}

export type ModelOutcome =
  | { ok: true; title: string; slot: number; seconds: number; status: number | null; selftestError: number | null }
  | {
      ok: false;
      title: string;
      slot: number;
      /** timeout：板子不回；closed：连接断了；other：别的（detail 里是原文） */
      code: ModelErrorCode | 'timeout' | 'closed' | 'other';
      /** 板子说的原因（页面用 why() 说成一句话）；没有就显示 detail */
      reason: BoardReason | null;
      offset: number | null;
      detail: string;
    };

/** 从模型库装时，下载或检查出的问题（这时还没开始装） */
export interface LibraryProblemNote {
  id: string;
  sessionId: number;
  /** 文件下载下来了但不对；下载失败时是 download */
  problem: LibraryProblem | 'download';
  detail?: string;
}

interface ModelsState {
  job: ModelJob | null;
  /** 上一次安装的结果，和它是在哪次连接上装的（换了连接就不显示） */
  outcome: (ModelOutcome & { sessionId: number }) | null;
  /** 正在从模型库下载哪一个，装到哪个位置 */
  downloading: string | null;
  downloadingSlot: number | null;
  libraryProblem: LibraryProblemNote | null;
  /** "安装 / 更新"里还没轮到的位置 */
  queue: number[];
  /** 正在清空的位置 */
  clearing: number | null;
}

export const useModels = create<ModelsState>()(() => ({
  job: null,
  outcome: null,
  downloading: null,
  downloadingSlot: null,
  libraryProblem: null,
  queue: [],
  clearing: null,
}));

const isInstallingModel = (): boolean => useModels.getState().job !== null;

const busy = (): boolean => isInstallingModel() || useModels.getState().downloading !== null || useModels.getState().clearing !== null;

/**
 * 把一个检查过的模型文件装到一个位置（走路模型在位置 0，装的时候到装完为止站不起来）。title 是给人看的名字。
 * 位置收不收这种模型由板子查（位置 0 只收走路模型，别的只收动作）。
 * 失败不抛异常，结果放在 outcome 里。装完以后板上的位置变了，调用的页面让 queries.ts 的缓存重读。
 */
export async function installModelFile(
  link: { session: DuckConnection; sessionId: number },
  bytes: Uint8Array,
  slot: number,
  title: string,
): Promise<void> {
  if (isInstallingModel()) {
    return;
  }
  // 装模型独占板子：别的页在更新固件、设置舵机……时不装
  const release = claimBoard('models');
  if (!release) {
    return;
  }
  const { session, sessionId } = link;
  useModels.setState({ job: { title, slot, phase: 'erase', done: 0, total: 1 }, outcome: null });
  const t0 = performance.now();
  try {
    const info = await installModel(askModels(session), slot, bytes, {
      onProgress: (phase, done, total) => useModels.setState({ job: { title, slot, phase, done, total } }),
    });
    const seconds = (performance.now() - t0) / 1000;
    // 能不能用只在 STATUS 里：读一次，也交给全局，顶栏和这一页马上是新的
    const status = decodeStatus(await session.request(Op.STATUS));
    session.publishStatus(status);
    useModels.setState({
      outcome: {
        ok: true,
        title,
        slot,
        seconds,
        status: status.model_status[slot] ?? null,
        selftestError: info.selftest_error,
        sessionId,
      },
    });
  } catch (error) {
    useModels.setState({
      outcome: {
        ok: false,
        title,
        slot,
        code: error instanceof ModelError ? error.code : error instanceof TimeoutError ? 'timeout' : error instanceof ClosedError ? 'closed' : 'other',
        reason: error instanceof ModelError ? error.reason : null,
        offset: error instanceof ModelError ? error.offset : null,
        detail: String(error),
        sessionId,
      },
    });
  } finally {
    useModels.setState({ job: null });
    release();
  }
}

/**
 * 从模型库装：下载（网站上随页面放着的 .bin）、核对和模型库的表一样，再装。
 * 下载失败、文件不对时不装，问题放在 libraryProblem 里，显示在那张卡片上。title 是给人看的名字。
 */
export async function installFromLibrary(
  link: { session: DuckConnection; sessionId: number },
  entry: LibraryEntry,
  slot: number,
  title: string,
): Promise<void> {
  // 下载完要装：别的页正在用板子就先不下
  if (busy() || boardOwner() !== null) {
    return;
  }
  const problem = (p: LibraryProblemNote['problem'], detail?: string) =>
    useModels.setState({ libraryProblem: { id: entry.id, sessionId: link.sessionId, problem: p, detail } });
  useModels.setState({ downloading: entry.id, downloadingSlot: slot, libraryProblem: null });
  let bytes: Uint8Array;
  try {
    const r = await fetch(libraryUrl(entry), { cache: 'no-cache' });
    if (!r.ok) {
      throw new Error(`HTTP ${r.status}`);
    }
    bytes = new Uint8Array(await r.arrayBuffer());
  } catch (error) {
    problem('download', String(error));
    return;
  } finally {
    useModels.setState({ downloading: null, downloadingSlot: null });
  }
  const checked = checkLibraryFile(entry, bytes);
  if (checked.problem) {
    problem(checked.problem);
    return;
  }
  await installModelFile(link, bytes, slot, title);
  const outcome = useModels.getState().outcome;
  if (outcome?.ok && outcome.slot === slot) {
    await applyLibraryAction(link.session, slot, entry.action);
  }
}

/**
 * 从模型库装好一个动作以后：这个模型在机器鸭上还没有设置（没有开关、不配音）时，配上它推荐的（LIBRARY_CHANNELS、LIBRARY_CUES）。
 * 设置跟着模型走：这个模型以前装过、设过的，板子会照原样给回来，这里不覆盖。
 * 推荐的通道被别的动作占了就不配开关。没有 SOUND（GPS 插座没设成语音板）或者没存成都不算装失败：遥控器页、声音页上看得到、也能改。
 */
async function applyLibraryAction(session: DuckConnection, slot: number, action: ActionKey): Promise<void> {
  if (slot === WALK_SLOT) {
    return;
  }
  let switches;
  try {
    switches = decodeSwitches(await session.request(Op.SWITCHES, switchesRequest.read()));
  } catch {
    return;
  }
  let cues = null;
  try {
    cues = decodeCues(await session.request(Op.SOUND, cuesRequest.read()));
  } catch {
    // 没有语音板：只管开关
  }
  const noSounds = !cues || CUE_MOMENTS.every((m) => !cues.cues[slot]?.[m].length);
  if ((switches.channels[slot] ?? 0) !== 0 || !noSounds) {
    return; // 这个模型设过
  }
  try {
    if (cues) {
      const want = LIBRARY_CUES[action];
      await session.request(Op.SOUND, cuesRequest.save(cues.cues.map((c, i) => (i === slot ? want : c))));
    }
    const channel = LIBRARY_CHANNELS[action];
    if (channel && switches.allowed.includes(channel) && !switches.channels.includes(channel)) {
      await session.request(Op.SWITCHES, switchesRequest.save(switches.channels.map((c, i) => (i === slot ? channel : c))));
    }
  } catch {
    // 见上
  }
}

/**
 * 模型库里的几个一个接一个装（"安装 / 更新"）：每个照 installFromLibrary 装到给它的位置；下载不到、文件不对、装失败就停在那一个，
 * 问题照样记在 libraryProblem 或 outcome 里。还没轮到的位置记在 queue 里。正在装别的时什么都不做。
 * 每装好一个调一次 afterEach（页面让板上各个位置重读，装好的那一行马上是新的）。
 */
export async function installLibrary(
  link: { session: DuckConnection; sessionId: number },
  items: readonly { entry: LibraryEntry; slot: number; title: string }[],
  afterEach: () => Promise<void> = async () => {},
): Promise<void> {
  if (busy()) {
    return;
  }
  const slots = items.map(({ slot }) => slot);
  try {
    for (const [i, { entry, slot, title }] of items.entries()) {
      useModels.setState({ outcome: null, queue: slots.slice(i + 1) });
      await installFromLibrary(link, entry, slot, title);
      const s = useModels.getState();
      if (s.libraryProblem || !s.outcome?.ok) {
        return;
      }
      await afterEach();
    }
  } finally {
    useModels.setState({ queue: [] });
  }
}

/**
 * 清空一个位置（MODELS 的 CLEAR）：板子擦掉它的文件头，这个动作就没有了。
 * 失败时结果放在 outcome 里（和装失败一样写在那一行下面）。
 */
export async function clearSlot(link: { session: DuckConnection; sessionId: number }, slot: number, title: string): Promise<void> {
  if (busy()) {
    return;
  }
  const release = claimBoard('models');
  if (!release) {
    return;
  }
  useModels.setState({ clearing: slot, outcome: null });
  try {
    await askModels(link.session)(modelsRequest.clear(slot), 1500);
    // 位置空了：它的状态在 STATUS 里，读一次交给全局
    link.session.publishStatus(decodeStatus(await link.session.request(Op.STATUS)));
  } catch (error) {
    useModels.setState({
      outcome: {
        ok: false,
        title,
        slot,
        code: error instanceof TimeoutError ? 'timeout' : error instanceof ClosedError ? 'closed' : 'other',
        reason: error instanceof ReplyError ? reasonOf(error) : null,
        offset: null,
        detail: String(error),
        sessionId: link.sessionId,
      },
    });
  } finally {
    useModels.setState({ clearing: null });
    release();
  }
}
