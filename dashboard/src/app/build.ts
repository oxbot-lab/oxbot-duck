// 这一版的版本号和从哪个提交编的：构建时 vite.config.ts 把 scripts/buildStamp.ts 算出来的写进 __BUILD__，
// 页面上由 BuildStamp.tsx 显示。和固件的 build-info 一个意思：有人反馈问题时看一眼就知道是哪一版。

export interface BuildStamp {
  /** 版本号：package.json 的 version，从 1.0.0 起，发新版时改 */
  version: string;
  /** 提交号的前 7 位；不在 git 仓库里编的是 unknown */
  commit: string;
  /** 编的时候有没提交的改动（包括没加进 git 的新文件） */
  dirty: boolean;
  /** 构建时间，ISO 格式 */
  time: string;
}

declare const __BUILD__: BuildStamp;

export const BUILD: BuildStamp = __BUILD__;

const pad = (n: number): string => String(n).padStart(2, '0');

/** 构建时间按看页面的人的本地时间写到分钟：2026-11-23 10:42 */
export function formatBuildTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
