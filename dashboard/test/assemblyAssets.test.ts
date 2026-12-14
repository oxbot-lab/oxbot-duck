import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { DATA, PARTS } from '../assembly-tutorial/src/data/load';
import type { AudioManifest } from '../assembly-tutorial/src/data/types';

// 本地提供 CDN 镜像时核对模型、字幕与音频。
const assets = new URL('../cdn/oxbot-duck/v1/assembly-tutorial/', import.meta.url);
const readAsset = (path: string) => readFileSync(new URL(path, assets));
const steps = DATA.chapters.flatMap((chapter) => chapter.steps);

function expectAudio(path: string) {
  const clip = readAsset(path);
  expect(clip.toString('ascii', 4, 8), path).toBe('ftyp');
  expect(clip.includes(Buffer.from('mdat')), path).toBe(true);
}

test.skipIf(!existsSync(assets))('每一步都有中文旁白，字幕文字和时间与该步的讲解一致', () => {
  const manifest: AudioManifest = JSON.parse(readAsset('audio/manifest.json').toString());
  const recordings = manifest.steps.zh!;
  expect(Object.keys(recordings).sort()).toEqual(steps.map((step) => step.id).sort());

  for (const step of steps) {
    const { file, duration, cues } = recordings[step.id]!;
    expect(file, step.id).toBe(`audio/zh/${step.id}.m4a`);
    expectAudio(file);
    expect(duration, step.id).toBeGreaterThan(0);
    expect(cues.map((cue) => cue.text).join('').replace(/\s/g, ''), step.id).toBe(step.narration!.zh.replace(/\s/g, ''));
    let previousEnd = 0;
    for (const cue of cues) {
      expect(cue.start, step.id).toBeGreaterThanOrEqual(previousEnd);
      expect(cue.end, step.id).toBeGreaterThan(cue.start);
      expect(cue.end, step.id).toBeLessThanOrEqual(duration);
      previousEnd = cue.end;
    }
  }
});

test.skipIf(!existsSync(assets))('实操中用到的舵机编号和接线提示都有本地提示音', () => {
  const manifest: { zh: Record<string, string> } = JSON.parse(readAsset('audio/cues/manifest.json').toString());
  const cues = new Set<string>();
  for (const step of steps) {
    for (const stage of step.handsOn?.stages ?? []) {
      if (stage.kind === 'assign') cues.add(String(stage.target));
      if (stage.kind === 'chain') {
        cues.add('wire');
        cues.add('wired');
      }
    }
  }
  for (const cue of cues) {
    expect(manifest.zh, cue).toHaveProperty(cue);
    expectAudio(`audio/cues/zh/id-${cue}.m4a`);
  }
});

interface AssemblyModel {
  scene: number;
  scenes: { nodes: number[] }[];
  nodes: { extras: { id: string }; mesh: number; translation: [number, number, number] }[];
  meshes: { primitives: unknown[] }[];
}

test.skipIf(!existsSync(assets))('装配模型包含完整的二进制数据，场景中每个零件都与教程清单对得上', () => {
  const bytes = readAsset('models/oxbot-duck.glb');
  expect(bytes.toString('ascii', 0, 4)).toBe('glTF');
  expect(bytes.readUInt32LE(4)).toBe(2);
  expect(bytes.readUInt32LE(8)).toBe(bytes.length);
  expect(bytes.toString('ascii', 16, 20)).toBe('JSON');
  const binaryOffset = 20 + bytes.readUInt32LE(12);
  expect(bytes.toString('ascii', binaryOffset + 4, binaryOffset + 8)).toBe('BIN\0');
  expect(bytes.readUInt32LE(binaryOffset)).toBe(bytes.length - binaryOffset - 8);

  const model: AssemblyModel = JSON.parse(bytes.toString('utf8', 20, binaryOffset));
  const roots = model.scenes[model.scene]!.nodes.map((index) => model.nodes[index]!);
  expect(roots.map((node) => node.extras.id).sort()).toEqual(PARTS.map((part) => part.id).sort());
  const byId = new Map(roots.map((node) => [node.extras.id, node]));
  for (const part of PARTS) {
    const node = byId.get(part.id)!;
    expect(model.meshes[node.mesh]?.primitives.length, part.id).toBeGreaterThan(0);
    // glTF 以米为单位，Y 向上；清单以 CAD 毫米记录，Z 向上，坐标保留三位小数。
    const [x, y, z] = node.translation;
    const center = [1000 * x, -1000 * z, 1000 * y];
    part.center.forEach((coordinate, axis) => expect(Math.abs(center[axis]! - coordinate), part.id).toBeLessThan(0.001));
  }
});
