// 模拟的音频板（YX9100-16P，DFPlayer 命令）：照 duck-onboard docs/protocol.md SOUND 一节回答 SOUND。
//
// 和真板的一个不同：这里假装音频板的 TX 接回了机器鸭，查询和应答都有回答，演示里能看到"查询音频板"的结果。
// 2026-11-15 的机器鸭上 TX 没接，真板上查询一个字节都收不到（页面会这样提示）。
// 放一首当作放 2 秒：模拟板子不知道每首多长。

import { Op, Reply, Why } from '../../protocol/commands';
import type { Cues } from '../../protocol/motionCues';
import { CUE_TABLE_BYTES, CUE_TRACKS, CUES_READ, CUES_SAVE, CueSource, cuesRequest, decodeCues, NO_CUES } from '../../protocol/motionCues';
import { MODEL_SLOTS, WALK_SLOT } from '../../protocol/status';
import type { SimContext, SimHandler, SimReply } from '../../sim/handler';
import { refuse } from '../../sim/handler';
import { ALL_LINK_NOTICES, AudioCmd, DEFAULT_VOLUME, audioFrame, MAX_VOLUME, SOUND_FOLDER, SoundFlag } from './protocol';
import { TRACKS, trackByNumber } from './tracks';

const KEEP_BYTES = 32;
const TRACK_MS = 2000;
/** 模拟的盘上是 01 文件夹里的 10 首（写入音频板写的那些） */
const FLASH_FILES = TRACKS.length;
/** 手册 3.3.4：未找到指定的文件 */
const ERROR = 0x40;
const NOT_FOUND = 6;

export class FakeAudioBoard {
  volume = MAX_VOLUME;
  /** 最近一次放的第几首；停了是 null */
  playing: { track: number; until: number } | null = null;
  /** 收到的命令，按顺序（测试看） */
  readonly commands: { command: number; parameter: number; flags: number }[] = [];
  private pending: number[] = [];

  /** 返回 [状态码, 回复数据]；请求不对回失败（类别 + 原因） */
  handle(payload: Uint8Array, now: number): SimReply {
    if (payload.length === 0) {
      const out = Uint8Array.from(this.pending);
      this.pending = [];
      return [Reply.OK, out];
    }
    if (payload.length !== 4) {
      return refuse(Why.MALFORMED);
    }
    if (payload[3]! & ~(SoundFlag.R7 | SoundFlag.NO_CHECKSUM | SoundFlag.ACK)) {
      return refuse(Why.VALUE);
    }
    const command = payload[0]!;
    const parameter = payload[1]! | (payload[2]! << 8);
    const flags = payload[3]!;
    this.commands.push({ command, parameter, flags });
    if (this.playing && now >= this.playing.until) {
      this.playing = null;
    }
    if (flags & SoundFlag.ACK) {
      this.answer(AudioCmd.ACK, 0);
    }
    switch (command) {
      case AudioCmd.PLAY_FILE:
        if (parameter >> 8 === SOUND_FOLDER && trackByNumber(parameter & 0xff)) {
          this.playing = { track: parameter & 0xff, until: now + TRACK_MS };
        } else {
          this.answer(ERROR, NOT_FOUND);
        }
        break;
      case AudioCmd.VOLUME:
        this.volume = Math.min(MAX_VOLUME, parameter);
        break;
      case AudioCmd.STOP:
        this.playing = null;
        break;
      case AudioCmd.RESET:
        this.playing = null;
        this.volume = MAX_VOLUME;
        break;
      case AudioCmd.Q_DEVICES:
        this.answer(command, 0x08); // 手册：Flash 在线
        break;
      case AudioCmd.Q_STATE:
        this.answer(command, this.playing ? 1 : 0);
        break;
      case AudioCmd.Q_VOLUME:
        this.answer(command, this.volume);
        break;
      case AudioCmd.Q_USB_FILES:
      case AudioCmd.Q_TF_FILES:
        this.answer(command, 0);
        break;
      case AudioCmd.Q_FLASH_FILES:
        this.answer(command, FLASH_FILES);
        break;
      default:
        break;
    }
    return [Reply.OK, new Uint8Array()];
  }

  private answer(command: number, parameter: number): void {
    this.pending.push(...audioFrame(command, parameter));
    if (this.pending.length > KEEP_BYTES) {
      this.pending = this.pending.slice(-KEEP_BYTES);
    }
  }
}

/**
 * 演示板子上存着的配音：位置 1 的啄地、位置 3 的起身，模型库推荐的那几段（预设混搭）。真板子上配音跟着模型走；
 * 这里不知道哪个位置装着什么，只按位置记。
 */
const DEMO_CUES: readonly Cues[] = Array.from({ length: MODEL_SLOTS }, (_, slot) =>
  ({
    1: { ...NO_CUES, start: [38, 43, 29], mouth: [26, 48, 25], done: [24, 39, 30] },
    3: { ...NO_CUES, done: [23, 32, 41] },
  })[slot] ?? NO_CUES,
);

/** 一个时刻能存的几段（和固件 actions.c 的 moment_ok 一样）：都是叫声、不重复、0 只在后面 */
function momentOk(tracks: Uint8Array): boolean {
  const calls = [...tracks].filter((t) => t !== 0);
  return (
    tracks.subarray(0, calls.length).every((t) => t !== 0) &&
    new Set(calls).size === calls.length &&
    calls.every((t) => trackByNumber(t) !== null && trackByNumber(t)!.category !== 'alert')
  );
}

/** 交给模拟板子的处理器：SOUND 由模拟的音频板回答 */
export class FakeSound implements SimHandler {
  readonly opcode = Op.SOUND;
  readonly version = 1;
  readonly board = new FakeAudioBoard();
  private preferences = Uint8Array.of(0, DEFAULT_VOLUME);
  private linkMask = ALL_LINK_NOTICES;
  /** 动作配音（04 读、05 存）：和固件一样，回复是来源加整张表 */
  private cues: { source: number; cues: readonly Cues[] } = { source: CueSource.SAVED, cues: DEMO_CUES };

  private cueReply(): SimReply {
    const out = cuesRequest.save(this.cues.cues);
    out[0] = this.cues.source;
    return [Reply.OK, out];
  }

  handle(payload: Uint8Array, ctx: SimContext): SimReply {
    if (payload.length === 1 && payload[0] === CUES_READ) return this.cueReply();
    if (payload.length === CUE_TABLE_BYTES && payload[0] === CUES_SAVE) {
      const moments = Array.from({ length: (CUE_TABLE_BYTES - 1) / CUE_TRACKS }, (_, i) => payload.subarray(1 + CUE_TRACKS * i, 1 + CUE_TRACKS * (i + 1)));
      const walk = moments.slice(WALK_SLOT * 5, WALK_SLOT * 5 + 5);
      if (!moments.every(momentOk) || walk.some((m) => m[0] !== 0)) return refuse(Why.VALUE);
      const table = decodeCues(payload);
      if (!ctx.limp) return refuse(Why.WALKING);
      this.cues = { source: CueSource.SAVED, cues: table.cues };
      return this.cueReply();
    }
    if (payload.length === 3 && payload[0] === 1) {
      if (payload[1]! > 1 || payload[2]! > 30) return refuse(Why.VALUE);
      if (!ctx.limp) return refuse(Why.WALKING);
      this.preferences = Uint8Array.of(payload[1]!, payload[2]!);
      return [Reply.OK, this.preferences.slice()];
    }
    if (payload.length === 1 && payload[0] === 0) return [Reply.OK, this.preferences.slice()];
    if (payload.length === 2 && payload[0] === 3) {
      if (payload[1]! > ALL_LINK_NOTICES) return refuse(Why.VALUE);
      if (!ctx.limp) return refuse(Why.WALKING);
      this.linkMask = payload[1]!;
      return [Reply.OK, Uint8Array.of(this.linkMask)];
    }
    if (payload.length === 1 && payload[0] === 2) return [Reply.OK, Uint8Array.of(this.linkMask)];
    return this.board.handle(payload, ctx.now);
  }
}

export const createSoundSim = (): SimHandler[] => [new FakeSound()];
