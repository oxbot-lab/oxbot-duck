// 跟网页一起发布的机器鸭固件（duck-onboard 编的 .bin）：文件在 public/firmware/（进 git），部署时随网页上传，页面从自己的网址下载。
// 出新版本：把 .bin 放进去，这里最前面加一行（最前面的是"最新"），notes 写这一版更新了什么（连上以后弹的框里列出来）。
// test/modules/firmware.test.ts 核对文件都在、sha256 对、是机器鸭固件，文件里带的 build-info 写的版本和提交和这里一样。

import type { ReleaseNotes } from '../types';

export interface FirmwareRelease {
  /** 固件自己报的版本（文件里 build-info 的 version=）。没打 tag 编的带 -dev，同一个版本号可以有好几份 */
  version: string;
  /** 编它的 duck-onboard 提交，前 7 位：和版本一起才认得出是哪一份 */
  commit: string;
  file: string;
  /** 下载到的文件不是这个就不刷 */
  sha256: string;
  /** 这一版更新了什么 */
  notes: ReleaseNotes;
}

/** 新的在前 */
export const FIRMWARE_RELEASES: readonly FirmwareRelease[] = [
  // 第一个正式版本：duck-onboard 的 tag v1.0.0，release.py 编的。和 79a7734（1.0.0-dev）做的事一样，只差版本号，79a7734 不再发布。
  // 模型库是模型文件第 5 版，只有 79a7734 以后的固件认。
  {
    version: '1.0.0',
    commit: '1772d82',
    file: 'oxbot-duck-firmware-1.0.0-1772d82.bin',
    sha256: '57ac359f84c5bb4335209371faebcd1448fd0ab99095757611f0e636ac551b52',
    notes: {
      zh: ['第一个正式版本'],
      en: ['First official release'],
    },
  },
];

export const firmwareReleaseUrl = (release: FirmwareRelease): string => `${import.meta.env.BASE_URL}firmware/${release.file}`;

/** 页面上显示的名字，也是选中以后"文件"那一行写的 */
export const firmwareReleaseName = (release: FirmwareRelease): string => `Oxbot Duck ${release.version} (${release.commit})`;

/** 板上的固件（INFO 报的版本和提交号）是列表里的第几份；不在列表里是 -1。版本和提交号都对上才算同一份：没打 tag 编的都带 -dev，同一个版本号可以有好几份 */
const indexOnBoard = (firmware: string, commit: string, releases: readonly FirmwareRelease[]): number =>
  commit ? releases.findIndex((r) => r.version === firmware && commit.startsWith(r.commit)) : -1;

/**
 * 板上的固件是这里的哪一份：
 * - latest：就是最新的那一份；
 * - older：是列表里的一份，但不是最新的，可以更新；
 * - other：不在列表里（自己编的，或者比这个页面还新）。
 */
export function releaseOnBoard(
  firmware: string,
  commit: string,
  releases: readonly FirmwareRelease[] = FIRMWARE_RELEASES,
): { is: 'latest' | 'older' | 'other'; latest: FirmwareRelease | null } {
  const at = indexOnBoard(firmware, commit, releases);
  return { is: at === 0 ? 'latest' : at > 0 ? 'older' : 'other', latest: releases[0] ?? null };
}

/** 比板上的固件新的几份，新的在前。板上是最新的、不在列表里的（自己编的，或者比这个页面还新）都没有 */
export function newerReleases(firmware: string, commit: string, releases: readonly FirmwareRelease[] = FIRMWARE_RELEASES): FirmwareRelease[] {
  const at = indexOnBoard(firmware, commit, releases);
  return at > 0 ? releases.slice(0, at) : [];
}
