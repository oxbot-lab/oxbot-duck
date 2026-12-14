import tutorial from '../../tutorial/oxbot-duck.tutorial.json';
import partsFile from '../../tutorial/parts.generated.json';
import type { AudioManifest, L10n, Lang, PartInfo, PartsFile, TutorialData } from './types';

export const DATA = tutorial as unknown as TutorialData;
export const PARTS: PartInfo[] = (partsFile as unknown as PartsFile).parts;
const PART_BY_ID = new Map(PARTS.map((p) => [p.id, p]));

/** 教程的三维模型和音频使用同一版本的 CDN 路径。 */
export const asset = (path: string) => `https://cdn.oxbot.cn/oxbot-duck/v1/assembly-tutorial/${path}`;

/** Narration audio is optional: without the manifest the tutorial plays with estimated timing and no sound. */
export async function loadAudioManifest(): Promise<AudioManifest | null> {
  try {
    const response = await fetch(asset('audio/manifest.json'), { cache: 'no-cache' });
    if (!response.ok) return null;
    return (await response.json()) as AudioManifest;
  } catch {
    return null;
  }
}

export function partLabel(id: string, lang: Lang): string {
  return DATA.partLabels?.[id]?.[lang] ?? PART_BY_ID.get(id)?.label ?? id;
}

export const partInfo = (id: string) => PART_BY_ID.get(id);
export const text = (value: L10n | string | undefined, lang: Lang) => (typeof value === 'string' ? value : value?.[lang] ?? '');
