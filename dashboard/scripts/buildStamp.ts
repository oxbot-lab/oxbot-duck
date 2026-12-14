// 构建时记下这一版的版本号（package.json 的 version）和从哪个提交编的，vite.config.ts 写进页面（src/app/build.ts）。

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BuildStamp } from '../src/app/build.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function buildStamp(now = new Date()): BuildStamp {
  const time = now.toISOString();
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  try {
    return { version, commit: git('rev-parse', '--short=7', 'HEAD'), dirty: git('status', '--porcelain', '--', '.') !== '', time };
  } catch {
    // 不在 git 仓库里（比如从压缩包编）：照样能编，页面上标"有没提交的改动"
    return { version, commit: 'unknown', dirty: true, time };
  }
}
