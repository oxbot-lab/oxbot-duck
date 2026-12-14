// 给音频板发命令、查询它。音频板只收不报（2026-11 的机器鸭没接它的 TX），所以应答和查询要发完等 0.3 秒再取回（和 onboard.py 一样）。

import type { DuckConnection } from '../../services';
import { Op } from '../../protocol/commands';
import type { AudioReply } from './protocol';
import { AUDIO_QUERIES, AudioCmd, parseAudioFrames, SoundFlag, soundRequest } from './protocol';

/** 发一条 SOUND、拿回复（音频板在这之前发来的字节） */
export type SoundLink = (payload: Uint8Array) => Promise<Uint8Array>;

export const soundLink =
  (link: Pick<DuckConnection, 'request'>): SoundLink =>
  (payload) =>
    link.request(Op.SOUND, payload);

const WAIT_MS = 300;
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SendOptions {
  /** 命令已经发出去（板子回了 OK），还没等应答 */
  onSent?(): void;
  sleep?(ms: number): Promise<void>;
}

/** 发一条命令；要了应答的话等一会儿取回，返回音频板应答了没有（没要应答是 null） */
export async function sendAudioCommand(link: SoundLink, command: number, value: number, flags: number, { onSent, sleep = realSleep }: SendOptions = {}): Promise<boolean | null> {
  await link(soundRequest.command(command, value, flags));
  onSent?.();
  if (!(flags & SoundFlag.ACK)) {
    return null;
  }
  await sleep(WAIT_MS);
  return parseAudioFrames(await link(soundRequest.collect())).some((f) => f.command === AudioCmd.ACK);
}

export interface QueryRow {
  command: number;
  answers: AudioReply[];
  raw: Uint8Array;
}

/** 挨个问音频板（在线的存储、播放状态、音量、文件数），每问一项就交给 onRow */
export async function queryAudioBoard(link: SoundLink, onRow: (rows: QueryRow[]) => void, sleep = realSleep): Promise<QueryRow[]> {
  const rows: QueryRow[] = [];
  await link(soundRequest.collect()); // 丢掉以前的字节
  for (const command of AUDIO_QUERIES) {
    await link(soundRequest.command(command));
    await sleep(WAIT_MS);
    const raw = await link(soundRequest.collect());
    rows.push({ command, answers: parseAudioFrames(raw).filter((f) => f.command === command), raw });
    onRow([...rows]);
  }
  return rows;
}
