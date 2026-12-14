import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const robot = join(ROOT, 'cdn/oxbot-duck/v1/robot/oxbot-duck.glb');

test('整机和教程使用同一版本的 CDN，生产静态目录不打包原件', () => {
  for (const [file, path] of [
    ['src/modules/calibration/RobotStage.tsx', 'robot/oxbot-duck.glb'],
    ['assembly-tutorial/src/data/load.ts', 'assembly-tutorial/'],
  ] as const) {
    expect(readFileSync(join(ROOT, file), 'utf8')).toContain(`https://cdn.oxbot.cn/oxbot-duck/v1/${path}`);
    expect(existsSync(join(ROOT, 'public', path))).toBe(false);
  }
});

test.skipIf(!existsSync(robot))('整机模型包含完整的 glTF 2.0 二进制数据', () => {
  const bytes = readFileSync(robot);
  expect(bytes.toString('ascii', 0, 4)).toBe('glTF');
  expect(bytes.readUInt32LE(4)).toBe(2);
  expect(bytes.readUInt32LE(8)).toBe(bytes.length);
  expect(bytes.toString('ascii', 16, 20)).toBe('JSON');
  const binaryOffset = 20 + bytes.readUInt32LE(12);
  expect(bytes.toString('ascii', binaryOffset + 4, binaryOffset + 8)).toBe('BIN\0');
  expect(bytes.readUInt32LE(binaryOffset)).toBe(bytes.length - binaryOffset - 8);
});
