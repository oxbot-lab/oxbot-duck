import type { Cue } from '../data/types';

/** 旁白清单未加载时，按每秒 4.2 个中文字估算播放时长。 */
export function estimateDuration(text: string): number {
  const count = text.replace(/\s/g, '').length;
  return count ? Math.max(1.2, count / 4.2) : 0;
}

function subtitleLines(text: string): string[] {
  const lines: string[] = [];
  for (const sentence of text.trim().split(/(?<=[。！？；])/u)) {
    let line = '';
    for (const part of sentence.trim().split(/(?<=[，、：])/u)) {
      if (line && line.length + part.length > 26) {
        lines.push(line.trim());
        line = '';
      }
      line += part;
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines;
}

/** 按字数给各句分配时长，最后一句到整段旁白末尾。 */
export function makeCues(text: string, duration: number): Cue[] {
  const lines = subtitleLines(text);
  const weights = lines.map((line) => line.replace(/\s/g, '').length + 2);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const round = (seconds: number) => Math.round(seconds * 1000) / 1000;
  let end = 0;
  return lines.map((line, index) => {
    const start = end;
    end += weights[index] / total * duration;
    return { start: round(start), end: round(index === lines.length - 1 ? duration : end), text: line };
  });
}
