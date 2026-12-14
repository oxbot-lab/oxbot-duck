// 连接页：右边是 USB、蓝牙两种连法。左边是装配教程、各模块声明的工具入口和演示，窄屏时排到连接卡片下面。

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Lang, MessageKey } from '../i18n';
import { translate, translateIn, useT } from '../i18n';
import type { DuckModule } from '../modules/types';
import type { DiscoveredCompanion } from '../store/connect';
import {
  connectBle,
  connectDemo,
  connectLan,
  connectUsb,
  discoverLanCompanions,
  formatCompanionName,
  savedLanHost,
} from '../store/connect';
import { dismissError, useDuck } from '../store/duck';
import { bluetoothAvailable, browserSupport } from '../transport/support';
import type { Port } from '../transport/transport';
import { BluetoothIcon, UsbIcon, WifiIcon } from '../ui/icons';
import { OxbotLoading } from '../ui/OxbotLoading';
import { Brand, LangButton, ThemeButton } from './BarParts';
import { BuildStamp } from './BuildStamp';
import { connectEntries, pagesBlockedOn, toolPath } from './pages';
import { releaseHolders } from './screenHold';

/** 连接页上列不列"看演示"：先不列，部署出去的网页 ?demo 也不认，只有 npm run dev 里打开 /?demo、/?demo=ble；以后要列改成 true */
const LIST_DEMO = false;

/** 这种连法的说明：要用另一种连法的页面列出来，没有就说"所有功能都能用" */
function portDesc(port: Port, lang: Lang): string {
  const blocked = pagesBlockedOn(port).map((m) => translateIn(m.id, 'nav', lang));
  return blocked.length === 0
    ? translate(lang, `connect.${port}.everything`)
    : translate(lang, `connect.${port}.desc`, { pages: blocked.join(translate(lang, 'connect.sep')) });
}

function ToolLabel({ title, description }: { title: string; description: string }) {
  return (
    <>
      <span className="tool-text">
        <strong>{title}</strong>
        <span>{description}</span>
      </span>
      <span className="tool-go" aria-hidden>›</span>
    </>
  );
}

export function ConnectPage() {
  const { t, lang } = useT();
  const navigate = useNavigate();
  const phase = useDuck((s) => s.phase);
  const error = useDuck((s) => s.error);
  const [support] = useState(browserSupport);
  const [bleOn, setBleOn] = useState(true);
  const [lanHost, setLanHost] = useState(savedLanHost);
  const [discovered, setDiscovered] = useState<DiscoveredCompanion[]>([]);
  const [scanningLan, setScanningLan] = useState(false);
  const busy = phase === 'connecting';

  const scanLan = useCallback(async () => {
    setScanningLan(true);
    try {
      const list = await discoverLanCompanions();
      setDiscovered(list);
    } finally {
      setScanningLan(false);
    }
  }, []);

  useEffect(() => {
    if (support.ble) {
      void bluetoothAvailable().then(setBleOn);
    }
  }, [support.ble]);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void discoverLanCompanions().then((list) => {
        if (!cancelled) {
          setDiscovered(list);
        }
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    const timer =
      import.meta.env.MODE === 'test'
        ? null
        : setInterval(() => {
            if (document.visibilityState === 'visible') {
              refresh();
            }
          }, 5000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
      if (timer !== null) {
        clearInterval(timer);
      }
    };
  }, []);
  // 到了连接页：上次占着屏幕的结果（刷写）不再占着。正在刷时外壳不会让人到这里来
  useEffect(() => releaseHolders(), []);

  const openEntry = (m: DuckModule) => void navigate(toolPath(m));
  // 连上了回哪一页：外壳的 Root 照 screenHold.ts 的表跳，这一页不管

  return (
    <div className="page-wrap">
      <header className="connect-top">
        <Brand />
        <span className="topbar-spacer" />
        <ThemeButton />
        <LangButton />
      </header>

      <main className="connect">
        <section className="connect-hero">
          <p className="kicker">{t('connect.kicker')}</p>
          <h1>
            {t('connect.title1')}
            <em>{t('connect.title2')}</em>
          </h1>
          <p className="lead">{t('connect.lead')}</p>
        </section>

        {/* 正在连接：盖一层 loading，不在卡片里插一条提示把下面挤开 */}
        {busy && <OxbotLoading text={t('connect.connecting')} />}
        <section className="liquid glass-card connect-card" aria-busy={busy}>
          {!support.secure && <p className="banner warn">{t('connect.needSecure')}</p>}
          {support.secure && !support.usb && !support.ble && <p className="banner warn">{t('connect.needChrome')}</p>}
          {error && (
            <div className="banner error" role="alert">
              <span className="grow">{t(`error.${error}` as MessageKey)}</span>
              <button className="btn btn-quiet" onClick={dismissError}>
                {t('dismiss')}
              </button>
            </div>
          )}

          <div className="option">
            <div className="option-head">
              <span className="option-icon">
                <UsbIcon />
              </span>
              <h2>{t('connect.usb.title')}</h2>
            </div>
            <p>{portDesc('usb', lang)}</p>
            {support.usb ? (
              <>
                <div className="actions">
                  <button className="btn btn-primary" disabled={busy} onClick={() => void connectUsb()}>
                    {t('connect.usb.action')}
                  </button>
                </div>
                <p className="note">{t('connect.usb.step')}</p>
              </>
            ) : (
              <p className="unsupported">{t('connect.noUsb')}</p>
            )}
          </div>

          <div className="option">
            <div className="option-head">
              <span className="option-icon">
                <BluetoothIcon />
              </span>
              <h2>{t('connect.ble.title')}</h2>
            </div>
            <p>{portDesc('ble', lang)}</p>
            {support.ble ? (
              <>
                {!bleOn && <p className="unsupported">{t('connect.bleOff')}</p>}
                <div className="actions">
                  <button className="btn btn-glass" disabled={busy} onClick={() => void connectBle('filtered')}>
                    {t('connect.ble.action')}
                  </button>
                  <button className="btn btn-quiet" disabled={busy} onClick={() => void connectBle('all')}>
                    {t('connect.ble.all')}
                  </button>
                </div>
                <p className="note">{t('connect.ble.step')}</p>
              </>
            ) : (
              <p className="unsupported">{t('connect.noBle')}</p>
            )}
          </div>

          <div className="option">
            <div className="option-head">
              <span className="option-icon">
                <WifiIcon />
              </span>
              <h2>{t('connect.lan.title')}</h2>
              <span className="topbar-spacer" />
              <button className="btn btn-quiet" type="button" disabled={busy || scanningLan} onClick={() => void scanLan()}>
                {t(scanningLan ? 'connect.lan.scanning' : 'connect.lan.refresh')}
              </button>
            </div>
            <p>{portDesc('lan', lang)}</p>
            {discovered.length > 0 ? (
              <div className="chips lan-devices">
                {discovered.map((dev) => {
                  const badge = dev.source === 'usb-direct' ? t('connect.lan.usbTag') : dev.ip;
                  return (
                    <button
                      key={`${dev.hostname}-${dev.endpoint}`}
                      type="button"
                      className="chip"
                      disabled={busy}
                      onClick={() => void connectLan(dev.endpoint)}
                    >
                      <strong>{formatCompanionName(dev.hostname)}</strong>
                      <span className="variant">{`${badge}${dev.serial ? ` · ${dev.serial}` : ''}`}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              !scanningLan && <p className="note">{t('connect.lan.empty')}</p>
            )}

            <details className="lan-manual">
              <summary>{t('connect.lan.manual')}</summary>
              <form
                className="actions lan-form spaced"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!busy && lanHost.trim()) {
                    void connectLan(lanHost.trim());
                  }
                }}
              >
                <input
                  className="input lan-input"
                  type="text"
                  value={lanHost}
                  disabled={busy}
                  aria-label={t('connect.lan.label')}
                  placeholder={t('connect.lan.placeholder')}
                  onChange={(e) => setLanHost(e.target.value)}
                />
                <button className="btn btn-glass" type="submit" disabled={busy || !lanHost.trim()}>
                  {t('connect.lan.action')}
                </button>
              </form>
            </details>
            <p className="note">{t('connect.lan.step')}</p>
          </div>
        </section>

        <div className="connect-tools">
          <a className="tool" href={busy ? undefined : `${import.meta.env.BASE_URL}assembly-tutorial/index.html`} aria-disabled={busy || undefined}>
            <ToolLabel title={t('connect.assembly')} description={t('connect.assemblyDesc')} />
          </a>
          <p className="connect-tools-title" id="connect-tools-title">{t('connect.tools')}</p>
          <ul className="tools" aria-labelledby="connect-tools-title">
            {connectEntries().map((m) => (
              <li key={m.id}>
                <button className="tool" disabled={busy} onClick={() => openEntry(m)}>
                  <ToolLabel title={translateIn(m.id, 'entry.title', lang)} description={translateIn(m.id, 'entry.desc', lang)} />
                </button>
              </li>
            ))}
            {LIST_DEMO && (
              <li className="tool">
                <span className="tool-text">
                  <strong>{t('connect.demo')}</strong>
                  <span>{t('connect.demoDesc')}</span>
                </span>
                <span className="tool-actions">
                  <button className="btn btn-glass" disabled={busy} onClick={() => void connectDemo('usb')}>
                    {t('connect.demoUsb')}
                  </button>
                  <button className="btn btn-glass" disabled={busy} onClick={() => void connectDemo('ble')}>
                    {t('connect.demoBle')}
                  </button>
                  <button className="btn btn-glass" disabled={busy} onClick={() => void connectDemo('lan')}>
                    {t('connect.demoLan')}
                  </button>
                </span>
              </li>
            )}
          </ul>
        </div>
      </main>
      <footer className="connect-foot">
        <BuildStamp />
      </footer>
    </div>
  );
}
