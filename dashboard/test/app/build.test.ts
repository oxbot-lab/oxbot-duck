// 页面上的版本（src/app/build.ts）：构建时写进来的版本号、提交号，和构建时间的写法。

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { BUILD, formatBuildTime } from '../../src/app/build';

test('构建时写进了 package.json 的版本号', () => {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  expect(BUILD.version).toBe(version);
  expect(BUILD.version).toMatch(/^\d+\.\d+\.\d+$/);
});

test('构建时写进了仓库现在的提交号', () => {
  const git = spawnSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' });
  const head = git.status === 0 ? git.stdout.trim() : 'unknown';
  expect(BUILD.commit).toBe(head);
  expect(typeof BUILD.dirty).toBe('boolean');
});

test('构建时间按本地时间写到分钟', () => {
  expect(formatBuildTime(new Date(2026, 10, 23, 9, 5, 59).toISOString())).toBe('2026-11-23 09:05');
});
