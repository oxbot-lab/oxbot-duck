// 装配教程的解锁记录：这个浏览器连过一次真的主控板，就记下它编号的哈希，以后打开教程不用再连。
// 教程自己的验证（assembly-tutorial/src/access）和地面站连上真的板子（connect.ts）都写这一份，同一个网站共用 localStorage。

import { toHex } from '../protocol/bytes';

const STORAGE_KEY = 'oxduck.a1';

/** 全 0、全 F 的编号是没烧序列号的板子，不能用来认主控 */
export const isBlankSerial = (serial: string): boolean => /^(?:0{24}|F{24})$/i.test(serial);

export function hasDeviceHash(): boolean {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value !== null && /^[0-9a-f]{64}$/i.test(value);
  } catch {
    return false;
  }
}

/** USB 和蓝牙都用 INFO.serial 的 24 位大写十六进制文本计算 SHA-256。 */
export async function rememberDevice(serial: string): Promise<void> {
  const bytes = new TextEncoder().encode(serial.toUpperCase());
  const hash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  try {
    localStorage.setItem(STORAGE_KEY, hash);
  } catch {
    // 网站存储受限时，已验证的用户仍可浏览本次教程。
  }
}
