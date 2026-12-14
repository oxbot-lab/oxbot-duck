import catalog from './factory-v1.json';
import { SOUND_FOLDER } from './protocol';

export type Track = (typeof catalog.tracks)[number];
export type SoundKind = Track['kind'];
export const TRACKS: readonly Track[] = catalog.tracks;
/** 走路自己的几个时刻放的几组（起步、张嘴、站起、挣扎）；动作的配音是每个位置上的模型自己选的几段（MotionCues.tsx） */
export const WALK_CUES = catalog.cues;
export const trackByNumber = (n: number): Track | null => TRACKS.find((track) => track.track === n) ?? null;
/** 能给动作配的叫声（不是提示语音），按类别、照音库 kinds 的顺序；一类里按名字（a、b、c…）排 */
export const CALL_KINDS: readonly { kind: SoundKind; calls: readonly Track[] }[] = catalog.kinds.map((kind) => ({
  kind,
  calls: TRACKS.filter((t) => t.kind === kind && t.category !== 'alert').sort((a, b) => a.name.localeCompare(b.name)),
}));
/** 这一段是它那类的第几段（从 1 起，和 onboard.py 的 call_text 一样）；那类只有一段时是 0 */
export const variantOf = (track: Track): number => {
  const kin = CALL_KINDS.find((k) => k.kind === track.kind)?.calls ?? [];
  return kin.length > 1 ? kin.indexOf(track) + 1 : 0;
};
export const FOLDER_NAME = String(SOUND_FOLDER).padStart(2, '0');
export const fileNameOf = (n: number): string => String(n).padStart(3, '0') + '.MP3';
export const trackUrl = (t: Track): string => import.meta.env.BASE_URL + 'sounds/' + fileNameOf(t.track);
