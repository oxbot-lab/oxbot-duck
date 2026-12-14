// 更新固件的整个流程：模拟板子收到 BOOTLOADER 断开 USB → 模拟的 ROM 引导程序出现 → 擦写、读回、跳走 → 新固件连上。

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import type { FlashEnv, FlashStep } from '../../src/modules/firmware/flow';
import { checkImage, FlashError, flashFirmware, looksWalkAll } from '../../src/modules/firmware/flow';
import { FIRMWARE_RELEASES, firmwareReleaseName, newerReleases, releaseOnBoard } from '../../src/modules/firmware/releases';
import { downloadFirmwareRelease } from '../../src/modules/firmware/store';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { Op, Reply, Why } from '../../src/protocol/commands';
import type { DuckStatus } from '../../src/protocol/status';
import { FakeDfuLoader } from '../../src/sim/fakeDfuLoader';
import { FakeDuck } from '../../src/sim/fakeDuck';
import { makeFirmwareImage } from '../../src/modules/firmware/sim';
import { FLASH_BASE } from '../../src/transport/dfu';
import { flush } from '../helpers';

describe('固件文件检查', () => {
  test('向量表', () => {
    expect(checkImage(makeFirmwareImage({ bytes: 4096 }))).toBeNull();
    const image = new Uint8Array(4096);
    const v = new DataView(image.buffer);
    v.setUint32(0, 0x20030000, true);
    v.setUint32(4, FLASH_BASE + 0x201, true);
    expect(checkImage(image)).toBeNull();
    v.setUint32(4, FLASH_BASE + 0x200, true);
    expect(checkImage(image)?.code).toBe('reset');
    expect(checkImage(new TextEncoder().encode('\x7fELF............'))?.code).toBe('stack');
    expect(checkImage(new Uint8Array(4))?.code).toBe('size');
  });

  test('walk-all 固件里有 DOMF', () => {
    expect(looksWalkAll(makeFirmwareImage({ bytes: 8192, walkAll: true }))).toBe(true);
    expect(looksWalkAll(makeFirmwareImage({ bytes: 8192, walkAll: false }))).toBe(false);
  });
});

describe('跟网页一起发布的机器鸭固件', () => {
  const dir = new URL('../../public/firmware/', import.meta.url);

  test('清单和 public/firmware/ 对得上，sha256 对，是机器鸭固件，文件里的 build-info 写的版本和提交和清单一样', () => {
    expect(readFileSync(new URL('LICENSES.txt', dir), 'utf8')).toBe(
      readFileSync(new URL('../../../firmware/LICENSES.txt', import.meta.url), 'utf8'));
    expect(readdirSync(dir).filter((name) => name.endsWith('.bin')).sort()).toEqual(FIRMWARE_RELEASES.map((r) => r.file).sort());
    // 名字和文件都不重复：下拉框按文件认，选中以后按名字认
    expect(new Set(FIRMWARE_RELEASES.map((r) => r.file)).size).toBe(FIRMWARE_RELEASES.length);
    expect(new Set(FIRMWARE_RELEASES.map(firmwareReleaseName)).size).toBe(FIRMWARE_RELEASES.length);
    for (const r of FIRMWARE_RELEASES) {
      const bytes = readFileSync(new URL(r.file, dir));
      expect(createHash('sha256').update(bytes).digest('hex'), r.file).toBe(r.sha256);
      expect(checkImage(new Uint8Array(bytes)), r.file).toBeNull();
      expect(looksWalkAll(new Uint8Array(bytes)), r.file).toBe(true);
      // duck-onboard 把 build-info 的文字编在固件里（BUILD_INFO 读的就是它）：没提交干净的固件（dirty=yes）不放
      const text = bytes.toString('latin1');
      const info = text.slice(text.indexOf('Oxbot Duck build-info 1'), text.indexOf('Oxbot Duck build-info 1') + 400);
      expect(info, r.file).toContain(`\nversion=${r.version}\n`);
      expect(info, r.file).toContain(`\ncommit=${r.commit}`);
      expect(info, r.file).toContain('\ndirty=no\n');
      expect(r.file).toContain(`${r.version}-${r.commit}`);
    }
  });

  test('版本下拉框：下载、核对 sha256；对不上、没下载下来都不选', async () => {
    const r = FIRMWARE_RELEASES[0]!;
    const bytes = readFileSync(new URL(r.file, dir));
    try {
      vi.stubGlobal('fetch', async () => new Response(bytes));
      expect(await downloadFirmwareRelease(r)).toMatchObject({ fileName: firmwareReleaseName(r), sha256: r.sha256, problem: null, walkAll: true });
      vi.stubGlobal('fetch', async () => new Response(bytes.subarray(1)));
      expect(await downloadFirmwareRelease(r)).toBeNull();
      vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
      expect(await downloadFirmwareRelease(r)).toBeNull();
      vi.stubGlobal('fetch', async () => {
        throw new TypeError('offline');
      });
      expect(await downloadFirmwareRelease(r)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** 一只模拟板子、一条连接、一个"USB 总线"：BOOTLOADER 以后引导程序出现，跳到新固件以后新板子出现 */
async function rig({ walking = false } = {}) {
  let loader: FakeDfuLoader | null = null;
  let granted = false;
  let rebooted: DuckStatus | null = null;
  let clock = 0;
  const statuses: DuckStatus[] = [];
  const listener: SessionListener = { status: (s) => statuses.push(s), calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} };
  const duck = new FakeDuck({
    port: 'usb',
    walking,
    latency: 'instant',
    onRestartIntoDfu: () => {
      loader = new FakeDfuLoader({
        onLeave: async () => {
          // 新固件启动：再连一只模拟板子，读第一份 STATUS
          const next = new DuckSession(new FakeDuck({ port: 'usb', latency: 'instant' }), listener);
          await next.start();
          rebooted = statuses.at(-1) ?? null;
          await next.close();
        },
      });
    },
  });
  const session = new DuckSession(duck, listener);
  await session.start();
  await flush();
  const steps: FlashStep[] = [];
  let picks = 0;
  const env: FlashEnv = {
    restartIntoDfu: () => session.restartIntoDfu(),
    grantedDfu: async () => (granted ? loader : null),
    chooseDfu: async () => {
      picks += 1;
      if (!loader) {
        throw new DOMException('No device selected.', 'NotFoundError');
      }
      granted = true;
      return loader;
    },
    waitForFirmware: async () => {
      for (let i = 0; i < 50 && !rebooted; i++) {
        await flush();
      }
      return rebooted;
    },
    // 板子的时间：等 DFU 设备出现的 4 秒不用真等
    sleep: async (ms) => {
      clock += ms;
      await flush();
    },
    now: () => clock,
  };
  const events = { step: (s: FlashStep) => steps.push(s), progress: () => {} };
  return { duck, session, env, events, steps, picks: () => picks, loader: () => loader, grant: () => (granted = true) };
}

describe('更新固件', () => {
  test('第一次：重启进 DFU、用户选设备、擦写、读回、启动，新固件连上', async () => {
    const r = await rig();
    const image = makeFirmwareImage({ bytes: 9000 });
    const result = await flashFirmware(image, r.env, r.events);
    expect(r.duck.received.get(Op.BOOTLOADER)).toBe(1);
    expect(r.picks()).toBe(1);
    expect(r.steps).toEqual(['restart', 'findDfu', 'pickDfu', 'erase', 'write', 'verify', 'start']);
    expect(r.loader()).not.toBeNull();
    expect(r.loader()!.flash.subarray(0, image.length)).toEqual(image);
    expect(result.verified).toBe(true);
    expect(result.device).toEqual({ name: 'Internal Flash', transferSize: 2048 });
    expect(result.status?.state).toBe(1);
    expect(r.duck.forbiddenSeen).toBe(0);
  });

  test('授权过：不用再选', async () => {
    const r = await rig();
    r.grant();
    await flashFirmware(makeFirmwareImage({ bytes: 3000 }), r.env, r.events);
    expect(r.picks()).toBe(0);
    expect(r.steps).not.toContain('pickDfu');
  });

  test('刷的不是机器鸭固件：写完、读回一样就算完，不等机器鸭连上', async () => {
    const r = await rig();
    r.grant();
    const image = makeFirmwareImage({ bytes: 5000, walkAll: false });
    const waitForFirmware = async (): Promise<DuckStatus | null> => {
      throw new Error('must not wait for the duck');
    };
    const result = await flashFirmware(image, { ...r.env, waitForFirmware }, r.events);
    expect(result).toMatchObject({ verified: true, status: null });
    expect(r.loader()!.flash.subarray(0, image.length)).toEqual(image);
    expect(r.steps.at(-1)).toBe('start');
  });

  test('机器鸭上着力：板子拒绝重启（NOT_NOW / WALKING），报 refused 和板子说的原因，什么都没写', async () => {
    const r = await rig({ walking: true });
    const error = await flashFirmware(makeFirmwareImage({ bytes: 3000 }), r.env, r.events).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FlashError);
    expect(error).toMatchObject({ code: 'refused', why: { status: Reply.NOT_NOW, why: Why.WALKING } });
    expect(r.loader()).toBeNull();
    await r.session.close();
  });

  test('没连板子（按 BOOT 键进的 DFU）也没有 DFU 设备：报 noDfu', async () => {
    const r = await rig();
    const env: FlashEnv = { ...r.env, restartIntoDfu: null };
    await expect(flashFirmware(makeFirmwareImage({ bytes: 3000 }), env, r.events)).rejects.toMatchObject({ code: 'noDfu' });
    expect(r.duck.received.get(Op.BOOTLOADER)).toBeUndefined();
    await r.session.close();
  });
});

describe('板上的固件是发布列表里的哪一份（INFO 报的版本和提交号）', () => {
  const notes = { zh: ['一条'], en: ['One'] };
  const releases = [
    { version: '0.3.0', commit: 'bbbbbbb', file: 'newest.bin', sha256: '', notes },
    { version: '0.2.0', commit: 'aaaaaaa', file: 'new.bin', sha256: '', notes },
    { version: '0.1.0-dev', commit: '28d095c', file: 'old.bin', sha256: '', notes },
  ];
  test('版本和提交号都对上才算同一份；INFO 的提交号是 8 位，列表里是 7 位', () => {
    expect(releaseOnBoard('0.3.0', 'bbbbbbb1', releases).is).toBe('latest');
    expect(releaseOnBoard('0.1.0-dev', '28d095c5', releases)).toMatchObject({ is: 'older', latest: releases[0] });
    // 同一个版本号、别的提交（自己编的开发版）；不是从 git 编的；比列表还新的
    expect(releaseOnBoard('0.1.0-dev', 'bb0d6f16', releases).is).toBe('other');
    expect(releaseOnBoard('0.3.0', '', releases).is).toBe('other');
    expect(releaseOnBoard('0.4.0', 'cccccccc', releases).is).toBe('other');
    expect(releaseOnBoard('0.3.0', 'bbbbbbb1', [])).toEqual({ is: 'other', latest: null });
  });

  test('有新版本时弹框列出的：比板上新的几份，新的在前；最新的、不在列表里的没有', () => {
    expect(newerReleases('0.1.0-dev', '28d095c5', releases)).toEqual([releases[0], releases[1]]);
    expect(newerReleases('0.2.0', 'aaaaaaa1', releases)).toEqual([releases[0]]);
    expect(newerReleases('0.3.0', 'bbbbbbb1', releases)).toEqual([]);
    expect(newerReleases('0.1.0-dev', 'bb0d6f16', releases)).toEqual([]);
  });

  test('每一版都写了更新了什么，两种语言条数一样（叫法、标点在 test/i18n.test.ts）', () => {
    for (const r of FIRMWARE_RELEASES) {
      expect(r.notes.zh.length, r.file).toBeGreaterThan(0);
      expect(r.notes.en.length, r.file).toBe(r.notes.zh.length);
    }
  });

  test('页面带的列表：最新的那一份认得出自己', () => {
    const latest = FIRMWARE_RELEASES[0]!;
    expect(releaseOnBoard(latest.version, `${latest.commit}0`).is).toBe('latest');
  });
});
