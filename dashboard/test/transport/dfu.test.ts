// DfuSe 对着模拟的 ROM 引导程序（sim/fakeDfuLoader.ts，照 duck-onboard web/test/dfu.test.js 的 FakeLoader）。

import { describe, expect, test } from 'vitest';
import { FakeDfuLoader } from '../../src/sim/fakeDfuLoader';
import { DfuSe, FLASH_BASE, parseLayout, sectorsFor } from '../../src/transport/dfu';

const FLASH_LAYOUT = '@Internal Flash   /0x08000000/512*002Kg';
const USD_LAYOUT = '@Option byte   /0x1FFFC000/01*512 g';

describe('DfuSe', () => {
  test('布局字符串', () => {
    const flash = parseLayout(FLASH_LAYOUT)!;
    expect(flash.name).toBe('Internal Flash');
    expect(flash.segments).toEqual([{ start: FLASH_BASE, sectorSize: 2048, count: 512, end: FLASH_BASE + 1024 * 1024, readable: true, erasable: true, writable: true }]);
    expect(parseLayout(USD_LAYOUT)!.segments[0]).toMatchObject({ start: 0x1fffc000, sectorSize: 512, count: 1 });
    expect(parseLayout('Internal Flash')).toBeNull();
    const ro = parseLayout('@x/0x08000000/04*016Ka,01*064Kg')!;
    expect(ro.segments[1]!.start).toBe(FLASH_BASE + 64 * 1024);
    expect(ro.segments[0]!.writable).toBe(false);
  });

  test('要擦的扇区', () => {
    const layout = parseLayout(FLASH_LAYOUT)!;
    const s = sectorsFor(layout, FLASH_BASE, 754152);
    expect(s).toHaveLength(Math.ceil(754152 / 2048));
    expect(s.at(-1)).toBe(FLASH_BASE + (s.length - 1) * 2048);
    expect(sectorsFor(layout, FLASH_BASE, 2048)).toEqual([FLASH_BASE]);
    expect(() => sectorsFor(layout, FLASH_BASE, 1024 * 1024 + 1)).toThrow(RangeError);
    expect(() => sectorsFor(parseLayout('@x/0x08000000/01*002Ka')!, FLASH_BASE, 16)).toThrow(RangeError);
  });

  test('擦除、写入、读回、跳到新固件；选项字节一次都没碰', async () => {
    const loader = new FakeDfuLoader();
    const dfu = new DfuSe(loader);
    await dfu.open();
    expect(dfu.transferSize).toBe(2048);
    await dfu.selectAlt(0);
    const image = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7 + 3) & 0xff);
    const phases = new Set<string>();
    await dfu.program(FLASH_BASE, image, (phase) => phases.add(phase));
    expect(loader.erased).toEqual([FLASH_BASE, FLASH_BASE + 2048, FLASH_BASE + 4096]);
    expect(loader.flash.subarray(0, image.length)).toEqual(image);
    expect(loader.flash.subarray(image.length, 3 * 2048).every((b) => b === 0xff)).toBe(true);
    expect(loader.flash[3 * 2048]).toBe(0x5a); // 镜像后面的没擦
    expect(await dfu.read(FLASH_BASE, image.length, (phase) => phases.add(phase))).toEqual(image);
    expect([...phases]).toEqual(['erase', 'write', 'verify']);
    await dfu.leave(FLASH_BASE);
    expect(loader.left).toBe(FLASH_BASE);
    expect(loader.usdWrites).toBe(0);
  });

  test('只写 0x08000000 起的片内 Flash', async () => {
    const loader = new FakeDfuLoader();
    const dfu = new DfuSe(loader);
    await dfu.open();
    await dfu.selectAlt(1);
    await expect(dfu.program(0x1fffc010, Uint8Array.of(3, 0xfc))).rejects.toThrow(RangeError);
    await expect(dfu.program(FLASH_BASE, Uint8Array.of(3, 0xfc))).rejects.toThrow(RangeError); // alt 1 的布局里没有 Flash
    expect([loader.usdWrites, loader.erased.length]).toEqual([0, 0]);
  });
});
