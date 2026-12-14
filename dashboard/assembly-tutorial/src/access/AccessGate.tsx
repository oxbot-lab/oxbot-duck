import { useState } from 'react';
import { browserSupport, type BrowserSupport } from '../../../src/transport/support';
import type { Port } from '../../../src/transport/transport';
import { BluetoothIcon, UsbIcon } from '../../../src/ui/icons';
import { IconChevron } from '../player/icons';
import './access.css';

const methods = [
  { port: 'usb', label: '通过 USB 连接', hint: '用 USB 数据线把主控板接到电脑，无需接电池或舵机。', Icon: UsbIcon },
  { port: 'ble', label: '通过蓝牙连接', hint: '给机器鸭上电，打开系统蓝牙，在设备列表中选择机器鸭。', Icon: BluetoothIcon },
] as const;

function failureMessage(error: unknown, port: Port): string {
  const name = error instanceof Error ? error.name : '';
  switch (name) {
    case 'NotFoundError':
      return '未选择设备。准备好后，可以重新选择。';
    case 'NotAllowedError':
    case 'SecurityError':
      return '浏览器没有授予连接权限。请允许本站访问设备后重试。';
    case 'NotADuckError':
    case 'ProtocolError':
      return '未能识别机器鸭主控板。请确认选中了已刷入机器鸭固件的主控板，再试一次。';
    default:
      return port === 'usb'
        ? '没有读到主控编号。请检查 USB 数据线，并关闭其他占用主控板的网页或程序后重试。'
        : '没有读到主控编号。请确认机器鸭已上电、系统蓝牙已打开，靠近机器鸭后重试。';
  }
}

function ConnectionHelp({ secure }: { secure: boolean }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'manual'>('idle');
  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopy('copied');
    } catch {
      setCopy('manual');
    }
  }

  if (!secure) return (
    <>
      <h1 id="access-title">请用 HTTPS 地址打开教程</h1>
      <p className="access-intro">本教程适用于 Duck V1 标准套件。连接 FLOW AIO45 即可；RK3566 属于用户另购、自装的 DIY 扩展。</p>
      <p className="access-intro">浏览器只允许 HTTPS 或 localhost 页面连接主控板。</p>
    </>
  );
  return (
    <>
      <h1 id="access-title">当前浏览器无法连接主控板</h1>
      <p className="access-intro">本教程适用于 Duck V1 标准套件。连接 FLOW AIO45 即可；RK3566 属于用户另购、自装的 DIY 扩展。</p>
      <p className="access-intro">
        {/Android/i.test(navigator.userAgent)
          ? '请复制本页地址，在安卓版 Chrome 中打开，通过蓝牙连接机器鸭。也可以把地址发到电脑，用 Chrome 打开。'
          : '请复制本页地址，发到电脑上。用电脑上的 Chrome 打开后，通过 USB 或蓝牙连接主控板，就能继续看这一节。'}
      </p>
      <div className="access-copy">
        <button type="button" className="bench-button" onClick={() => void copyAddress()}>复制本页地址</button>
        <span role="status">{copy === 'copied' ? '已复制本页地址' : copy === 'manual' ? '请手动复制下面的地址。' : ''}</span>
        {copy === 'manual' && <input aria-label="本页地址" value={location.href} readOnly onFocus={(event) => event.currentTarget.select()} />}
      </div>
    </>
  );
}

type Verify = (port: Port) => Promise<void>;

function ConnectionOptions({ support, verify }: { support: BrowserSupport; verify: Verify }) {
  const [connecting, setConnecting] = useState<Port | null>(null);
  const [message, setMessage] = useState('');
  const preferBluetooth = support.ble && (!support.usb || /Android|iPad|iPhone|iPod/i.test(navigator.userAgent));
  const choices = preferBluetooth ? [...methods].reverse() : methods;
  const notice = connecting ? '请在设备列表中选择机器鸭，选好后会自动读取主控编号。' : message;

  async function connect(port: Port) {
    if (connecting || !support[port]) return;
    setConnecting(port);
    setMessage('');
    try {
      await verify(port);
    } catch (error) {
      setMessage(failureMessage(error, port));
    } finally {
      setConnecting(null);
    }
  }

  return (
    <>
      <h1 id="access-title">连接机器鸭，打开装配教程</h1>
      <p className="access-intro">本教程适用于 Duck V1 标准套件。连接 FLOW AIO45 即可；RK3566 属于用户另购、自装的 DIY 扩展。</p>
      <p className="access-intro">
        {preferBluetooth
          ? '给机器鸭上电，点「通过蓝牙连接」完成首次验证。以后用这个浏览器就能直接看。'
          : '首次查看时，请连接一次主控板。以后用这个浏览器打开教程，就可以直接观看。'}
      </p>
      <div className="access-methods">
        {choices.map(({ port, label, hint, Icon }) => (
          <button key={port} type="button" className="access-method" disabled={connecting !== null || !support[port]}
            aria-label={label} aria-describedby={`access-hint-${port}`} onClick={() => void connect(port)}>
            <span className="access-icon"><Icon /></span>
            <span>
              <strong>{label}</strong>
              <span className="access-hint" id={`access-hint-${port}`}>
                {support[port] ? hint : '此浏览器不支持这种连接方式。'}
              </span>
            </span>
            <IconChevron />
          </button>
        ))}
      </div>
      <div role="status">
        {notice && <p className={connecting ? 'banner' : 'banner banner-error'}>{notice}</p>}
      </div>
    </>
  );
}

export function AccessGate({ verify }: { verify: Verify }) {
  const support = browserSupport();
  return (
    <div className="app">
      <header className="topbar">
        <span className="wordmark"><img src="../oxbot-logo.svg" alt="Oxbot" /></span>
        <span className="topbar-title">装配教程</span>
        <div className="topbar-spacer" />
        <a className="home-link" href="../#/connect">返回地面站</a>
      </header>
      <main className="tutorial-access">
        <section className="access-panel" aria-labelledby="access-title">
          {support.usb || support.ble
            ? <ConnectionOptions support={support} verify={verify} />
            : <ConnectionHelp secure={support.secure} />}
        </section>
      </main>
    </div>
  );
}
