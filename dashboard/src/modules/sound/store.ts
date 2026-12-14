// 声音页的状态和动作。页面只显示这里的状态、按钮调这里的动作；音量、最近发出的命令（放歌时的进度靠它）、提示在这里。
// 两个排查用的开关、查询音频板的结果是页面上的（SoundPage.tsx），离开就不留：开关经 SoundTarget.flags 交进来。
// 页面自己还留"按编号放"的输入框和进度条的计时。发命令、查询的步骤在 flow.ts。
//
// 结果属于一次连接：换了连接页面看到的是初始的样子（viewOf），旧连接上迟到的结果也不会写进来。

import { Reply, Why } from '../../protocol/commands';
import type { BoardReason, Failure } from '../../protocol/errors';
import { failedWith, failureOf, reasonOf, ReplyError } from '../../protocol/errors';
import type { QueryRow, SoundLink } from './flow';
import { queryAudioBoard, sendAudioCommand } from './flow';
import { AudioCmd, DEFAULT_VOLUME, audioFrame, soundRequest, SOUND_FOLDER, SoundFlag } from './protocol';
import type { SoundKey } from './strings';
import type { Track } from './tracks';
import { trackByNumber } from './tracks';
import { sessionScoped } from '../../services/sessionScoped';

/** 最近一次发出的命令：页面显示发了什么、发出去的帧；放歌时按文件长度估计进度 */
export interface Sent {
  what: 'play' | 'volume' | 'stop';
  value: number;
  track: Track | null;
  frame: Uint8Array;
  /** 发出的时刻（performance.now()） */
  at: number;
}

export interface SoundNote {
  tone: 'ok' | 'warn' | 'error';
  key: SoundKey;
  vars?: Record<string, string | number>;
  /** 板子回的失败：页面用 why() 说成一句话，填进 {reason} */
  reason?: BoardReason;
  /** 别的失败（没回复、连接断了……）：页面用 failure() 说成一句话，填进 {error} */
  failure?: Failure;
}

export interface SoundState {
  /** 下面的结果是哪次连接上得到的 */
  sessionId: number | null;
  /** 音量滑块的位置：拖动时马上变，停下才发 */
  volume: number;
  sent: Sent | null;
  note: SoundNote | null;
}

const initial: SoundState = { sessionId: null, volume: DEFAULT_VOLUME, sent: null, note: null };

const scoped = sessionScoped(initial);

export const useSound = scoped.use;

/** 动作要的东西：这次连接上发 SOUND 的函数、连接的编号；测试把等音频板应答的 0.3 秒换成不等 */
export interface SoundTarget {
  link: SoundLink;
  sessionId: number;
  /** 排查用的两个开关（页面上的）：SoundFlag.NO_CHECKSUM 帧不带校验，SoundFlag.ACK 要音频板应答 */
  flags: number;
  sleep?: (ms: number) => Promise<void>;
}

/** 页面看到的状态：不是这次连接的就当是初始的 */
export const viewOf = scoped.view;

/** 板子回的失败按原因说：语音板的发送队列满了（SOUND_FULL）是"过一会儿再试"，别的把原因说出来 */
export function noteFor(error: unknown): SoundNote {
  if (failedWith(error, Why.SOUND_FULL)) {
    return { tone: 'warn', key: 'sound.busy' };
  }
  if (error instanceof ReplyError) {
    return { tone: error.status === Reply.NOT_NOW ? 'warn' : 'error', key: 'sound.refused', reason: reasonOf(error) };
  }
  return { tone: 'error', key: 'sound.error', failure: failureOf(error) };
}

// ---------- 内部 ----------

const patch = scoped.patch;

/** 页面上两个排查开关 → 发给板子的 flags */
export const flagsOf = (noChecksum: boolean, ack: boolean): number => (noChecksum ? SoundFlag.NO_CHECKSUM : 0) | (ack ? SoundFlag.ACK : 0);

/** 发一条命令。命令之间不互相等：板子一问一答排着队发，音频板自己会打断上一首 */
let playbackGeneration = 0;
async function send(t: SoundTarget, what: Sent['what'], command: number, value: number, track: Track | null = null): Promise<void> {
  const flags = t.flags;
  scoped.start(t.sessionId, { note: null });
  const set = (change: Partial<SoundState>) => patch(t.sessionId, change);
  const generation = what === 'volume' ? playbackGeneration : ++playbackGeneration;
  try {
    if (what === 'play') {
      await t.link(soundRequest.volume(viewOf(useSound.getState(), t.sessionId).volume, flags & ~SoundFlag.ACK));
      // 主控确认的是命令入队；YX9100 处理音量后才能接收点播。
      if (t.sleep) await t.sleep(150);
      else await new Promise((resolve) => setTimeout(resolve, 150));
      if (generation !== playbackGeneration) return;
    }
    const acked = await sendAudioCommand(t.link, command, value, flags, {
      onSent: () => set({ sent: { what, value, track, frame: audioFrame(command, value, flags), at: performance.now() } }),
      sleep: t.sleep,
    });
    if (acked !== null) {
      set({ note: acked ? { tone: 'ok', key: 'sound.acked' } : { tone: 'warn', key: 'sound.ackNone' } });
    }
  } catch (error) {
    set({ note: noteFor(error) });
  }
}

// ---------- 动作（页面上的按钮） ----------

/** 放 01 文件夹里的 NNN.MP3（0x0F，参数高字节文件夹、低字节文件） */
export const playSound = (t: SoundTarget, n: number): Promise<void> => send(t, 'play', AudioCmd.PLAY_FILE, (SOUND_FOLDER << 8) | n, trackByNumber(n));

export const stopSound = (t: SoundTarget): Promise<void> => send(t, 'stop', AudioCmd.STOP, 0);

/** 拖动音量停下多久才发 */
export const VOLUME_SETTLE_MS = 200;
let volumeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 拖动音量：滑块上的数字马上变，停下 0.2 秒再发（一条命令要 10 ms，固件的发送队列只放得下 6 条）。
 * 停下以前切到别的页，音量照样发出去。
 */
export function changeVolume(t: SoundTarget, level: number): void {
  scoped.start(t.sessionId, { volume: level });
  if (volumeTimer) {
    clearTimeout(volumeTimer);
  }
  volumeTimer = setTimeout(() => {
    volumeTimer = null;
    void send(t, 'volume', AudioCmd.VOLUME, level);
  }, VOLUME_SETTLE_MS);
}

let querying = false;

/**
 * 挨个问音频板，每问完一项交给 onRows（页面一行行显示）；同时只查一次，正在查时再调返回 null。
 * 查完返回全部的行；出错变成提示，返回 null
 */
export async function queryBoard(t: SoundTarget, onRows: (rows: QueryRow[]) => void = () => {}): Promise<QueryRow[] | null> {
  if (querying) {
    return null;
  }
  querying = true;
  scoped.start(t.sessionId, { note: null });
  try {
    let last: QueryRow[] = [];
    await queryAudioBoard(
      t.link,
      (rows) => {
        last = rows;
        onRows(rows);
      },
      t.sleep,
    );
    return last;
  } catch (error) {
    patch(t.sessionId, { note: noteFor(error) });
    return null;
  } finally {
    querying = false;
  }
}
