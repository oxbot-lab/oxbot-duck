import { useState } from 'react';
import { DATA, text } from '../data/load';
import { t } from '../i18n';
import { ProgressModel } from '../scene/ProgressModel';
import { Scene } from '../scene/Scene';
import { usePlayer } from '../store';
import { HandsOnBanner } from './HandsOn';
import { InstructionCard } from './InstructionCard';
import { Callouts, Illustration, Subtitle } from './Overlay';
import { PlaybackBar } from './PlaybackBar';
import { Sidebar } from './Sidebar';
import { IconInfo, IconList } from './icons';
import { usePlayback } from './usePlayback';

/** Keep in sync with the 1179 px media query in app.css. */
const DRAWER_BELOW = 1180;

export function Tutorial() {
  usePlayback();
  const lang = usePlayer((s) => s.lang);
  const modelReady = usePlayer((s) => s.modelReady);
  const hasAudio = usePlayer((s) => Boolean(s.audio));
  const audioChecked = usePlayer((s) => s.audioChecked);
  const userCamera = usePlayer((s) => s.userCamera);
  const error = usePlayer((s) => s.error);
  // Wide screens: both side panels open and collapsible. Below 1180 px the chapter list is a drawer.
  const [leftOpen, setLeftOpen] = useState(() => window.innerWidth >= DRAWER_BELOW);
  const [rightOpen, setRightOpen] = useState(true);
  const closeDrawer = () => { if (window.innerWidth < DRAWER_BELOW) setLeftOpen(false); };

  return (
    <div className={`app${leftOpen ? ' left-open' : ''}${rightOpen ? ' right-open' : ''}`}>
      <header className="topbar">
        <button type="button" className="icon-button" aria-label={t('toggleChapters', lang)} title={t('toggleChapters', lang)}
          aria-pressed={leftOpen} onClick={() => setLeftOpen((v) => !v)}><IconList /></button>
        <span className="wordmark"><img src="../oxbot-logo.svg" alt="Oxbot" /></span>
        <span className="topbar-title">{text(DATA.title, lang)}</span>
        <div className="topbar-spacer" />
        <a className="home-link" href="../#/connect">返回地面站</a>
        <button type="button" className="icon-button" aria-label={t('toggleDetails', lang)} title={t('toggleDetails', lang)}
          aria-pressed={rightOpen} onClick={() => setRightOpen((v) => !v)}><IconInfo /></button>
      </header>

      <div className="main">
        <div className="left-slot">
          <Sidebar onNavigate={closeDrawer} />
        </div>
        {leftOpen && <button type="button" className="scrim" aria-label={t('toggleChapters', lang)} onClick={() => setLeftOpen(false)} />}

        <section className="stage">
          <div className="viewport">
            <Scene />
            <ProgressModel />
            <Callouts />
            <Illustration />
            {modelReady && !userCamera && <div className="viewport-hint">{t('dragHint', lang)}</div>}
            <Subtitle />
            <HandsOnBanner />
          </div>
          {error && <div className="banner banner-error"><strong>{t('dataError', lang)}</strong> {error}</div>}
          {audioChecked && !hasAudio && <div className="banner">{t('noAudio', lang)}</div>}
          <PlaybackBar />
        </section>

        <div className="right-slot">
          <InstructionCard />
        </div>
      </div>
    </div>
  );
}
