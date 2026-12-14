// 这个浏览器能用哪种连接。要求用谷歌浏览器（Chrome）：Web Serial 只有桌面版 Chrome 有，
// Web Bluetooth 桌面版和安卓版 Chrome 有；Safari、Firefox 都没有。两样都要安全上下文（HTTPS 或 localhost）。

export interface BrowserSupport {
  secure: boolean;
  usb: boolean;
  ble: boolean;
  lan: boolean;
}

export function browserSupport(): BrowserSupport {
  const secure = globalThis.isSecureContext === true;
  const nav = globalThis.navigator as Navigator | undefined;
  return {
    secure,
    usb: secure && !!nav && 'serial' in nav,
    ble: secure && !!nav && 'bluetooth' in nav,
    lan: typeof globalThis.WebSocket === 'function',
  };
}

/** 系统蓝牙关着、或者电脑没有蓝牙时为 false；Chrome 没有这个接口时当作有 */
export async function bluetoothAvailable(): Promise<boolean> {
  try {
    return (await navigator.bluetooth.getAvailability?.()) ?? true;
  } catch {
    return true;
  }
}
