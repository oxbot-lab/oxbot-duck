// 声音页：音频板（YX9100，接 GPS 插座）上的声音。三张卡片：
// 1. 自动配音：开关、音量、连接播报（MotionSoundSettings），走路时的几组声音（在电脑上试听），每个动作的配音（MotionCues）。
//    这些设置存在机器鸭上，只在松力时能改。
// 2. 出厂音库：95 首按类别列出来，在电脑上试听，或者让机器鸭放（点播音量、放、停止）。
// 3. 排查（收起来的）：按编号放、帧的两个开关、查询音频板，和最近发出去的帧。
// 音频板只收不报（2026-11 的机器鸭没接它的 TX），所以"正在放"是网页按文件长度估计的，不是音频板说的。
// 状态和动作都在 store.ts：这里只显示，按钮调 store 的动作。页面自己只留"按编号放"的输入框和进度条的计时。

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { toHex } from '../../protocol/bytes';
import { useSession } from '../../services';
import { useActionBlocker } from '../../services/facts';
import { soundLink } from './flow';
import { MAX_FILE, MAX_VOLUME } from './protocol';
import { soundRule } from './rule';
import type { QueryRow } from './flow';
import type { Sent, SoundState, SoundTarget } from './store';
import { changeVolume, flagsOf, playSound, queryBoard, stopSound, useSound, viewOf } from './store';
import type { SoundKey } from './strings';
import { MotionCues } from './MotionCues';
import { MotionSoundSettings } from './MotionSoundSettings';
import manifestUrl from './factory-v1.json?url';
import type { Track } from './tracks';
import { WALK_CUES, TRACKS, trackUrl } from './tracks';

const useSoundT = () => useT<SoundKey>('sound');
const spaced = (bytes: Uint8Array) => toHex(bytes).replace(/(..)(?!$)/g, '$1 ').toUpperCase();
const GROUPS = ['alert', 'interaction', 'motion', 'comfort', 'emotion'] as const;

/** 在电脑上放一首，音量压低 */
function previewOn(player: HTMLAudioElement | null, track: Track) {
  if (!player) {
    return;
  }
  player.src = trackUrl(track);
  player.volume = 0.1;
  void player.play().catch(() => {});
}

/** 最近一次让机器鸭放的、停的；放歌时按文件长度画一条估计的进度 */
function SentLine({ sent }: { sent: Sent }) {
  const { t } = useSoundT();
  const [now, setNow] = useState(() => performance.now());
  const seconds = sent.what === 'play' ? (sent.track?.seconds ?? 0) : 0;
  const running = seconds > 0 && now - sent.at < seconds * 1000;
  useEffect(() => {
    if (seconds <= 0) {
      return;
    }
    const id = setInterval(() => setNow(performance.now()), 50);
    const stop = setTimeout(() => clearInterval(id), seconds * 1000 + 100);
    return () => {
      clearInterval(id);
      clearTimeout(stop);
    };
  }, [sent, seconds]);
  if (sent.what === 'volume') {
    return null;
  }
  const text =
    sent.what === 'play'
      ? t('sound.sentPlay', { track: sent.track?.track ?? sent.value & 0xff, name: sent.track ? `${t(`kind.${sent.track.kind}` as SoundKey)} · ${sent.track.seconds.toFixed(1)} s` : '—' })
      : t('sound.sentStop');
  return (
    <div className="sent-line">
      <div className="sent-text">
        {running && <span className="eq" aria-hidden><i /><i /><i /></span>}
        <span>{text}</span>
      </div>
      {sent.what === 'play' && seconds > 0 && (
        <div className="progress" title={t('sound.estimate')}>
          <i style={{ width: `${Math.min(100, ((now - sent.at) / (seconds * 1000)) * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

/** 机器鸭上着力时自己放的声音：设置存在板上 */
/** connected：null 是连着、还在读板子的状态，先什么都不说（不说"连上以后能设"） */
function AutoCard({ connected }: { connected: boolean | null }) {
  const { t } = useSoundT();
  const player = useRef<HTMLAudioElement>(null);
  // 每组点一次放下一首，轮着放
  const turn = useRef<Record<string, number>>({});
  return (
    <section className="liquid glass-card card">
      <h2>{t('auto.title')}</h2>
      <p className="lead">{t('auto.lead')}</p>
      {connected ? <MotionSoundSettings /> : connected === false && <p className="sub">{t('auto.offline')}</p>}
      <h3>{t('auto.walk')}</h3>
      <p className="sub">{t('auto.walkLead')}</p>
      <div className="chips">
        {Object.entries(WALK_CUES).map(([event, numbers]) => (
          <button
            key={event}
            className="chip"
            onClick={() => {
              const i = turn.current[event] ?? 0;
              const track = TRACKS.find((item) => item.track === numbers[i % numbers.length]);
              if (track) {
                previewOn(player.current, track);
              }
              turn.current[event] = i + 1;
            }}
          >
            ▶ {t(`cue.${event}` as SoundKey)}
          </button>
        ))}
      </div>
      {connected && <MotionCues />}
      <audio ref={player} preload="none" hidden />
    </section>
  );
}

/** 出厂音库：按类别找一首，在电脑上听，或者让机器鸭放 */
function LibraryCard({ s, target, disabled }: { s: SoundState; target: SoundTarget | null; disabled: boolean }) {
  const { t, noteVars } = useSoundT();
  const [selected, select] = useState(1);
  const player = useRef<HTMLAudioElement>(null);
  const track = TRACKS.find((item) => item.track === selected)!;
  const choose = (item: Track) => {
    select(item.track);
    previewOn(player.current, item);
  };
  return (
    <section className="liquid glass-card card">
      <h2>{t('library.title')}</h2>
      <p className="lead">
        {t('sound.soundsLead', { n: TRACKS.length })} <a href="#/tool/audioBoard">{t('sound.writeLink')}</a>
      </p>
      <div className="sound-groups">
        {GROUPS.map((group) => (
          <details key={group}>
            <summary>{t(`group.${group}` as SoundKey)}</summary>
            {[...new Set(TRACKS.filter((item) => item.category === group).map((item) => item.kind))].map((kind) => (
              <div key={kind} className="sound-kind">
                <span className="sub">{t(`kind.${kind}` as SoundKey)}</span>
                <div className="chips">
                  {TRACKS.filter((item) => item.kind === kind).map((item) => (
                    <button key={item.track} className="chip" aria-pressed={item.track === selected} onClick={() => choose(item)}>
                      #{item.track} · {item.seconds} s
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </details>
        ))}
      </div>
      <h3>
        #{track.track} {t(`kind.${track.kind}` as SoundKey)} · {track.name} · {track.seconds} s
      </h3>
      <label className="field">
        <span>{t('sound.preview')}</span>
        <audio ref={player} controls preload="none" onLoadedMetadata={(e) => { e.currentTarget.volume = 0.1; }} src={trackUrl(track)} />
      </label>
      {target && (
        <div className="field-row actions">
          <label className="field volume">
            <span>
              {t('sound.manualVolume')} <strong>{s.volume}</strong>
            </span>
            <input type="range" min={0} max={MAX_VOLUME} step={1} value={s.volume} disabled={disabled} onChange={(e) => changeVolume(target, Number(e.target.value))} />
          </label>
          <button
            className="btn btn-primary"
            disabled={disabled}
            onClick={() => {
              player.current?.pause();
              void playSound(target, selected);
            }}
          >
            {t('sound.robotPlay')}
          </button>
          <button className="btn btn-glass" disabled={disabled} onClick={() => void stopSound(target)}>
            {t('sound.stop')}
          </button>
        </div>
      )}
      {target && <p className="sub">{t('sound.volumeHint')}</p>}
      {s.sent && <SentLine sent={s.sent} />}
      {/* 发给 Oxbot Duck 的结果写在播放按钮这张卡里，不写在页顶（曲目列表长，页顶多半看不见） */}
      {s.note && (
        <p className={`banner ${s.note.tone} spaced`} role={s.note.tone === 'error' ? 'alert' : 'status'}>
          {t(s.note.key, noteVars(s.note))}
        </p>
      )}
      <p className="sub">
        <a href={manifestUrl} download="factory-v1.json">{t('sound.manifest')}</a> · <a href={import.meta.env.BASE_URL + 'sounds/NOTICE.txt'} target="_blank" rel="noopener">{t('sound.credits')}</a>
      </p>
    </section>
  );
}

interface Troubleshoot {
  noChecksum: boolean;
  ack: boolean;
  setNoChecksum(on: boolean): void;
  setAck(on: boolean): void;
}

/** 音频板不响时用：收起来，平时不占地方 */
function TroubleshootCard({
  s,
  target,
  disabled,
  sessionId,
  debug,
}: {
  s: SoundState;
  target: SoundTarget | null;
  disabled: boolean;
  sessionId: number;
  debug: Troubleshoot;
}) {
  const { t } = useSoundT();
  const [number, setNumber] = useState('1');
  const n = Number(number);
  const okNumber = Number.isInteger(n) && n >= 1 && n <= MAX_FILE;
  // 查询的结果是这一页上的：记着是哪次连接查的，换了连接就不显示；离开就没了
  const [result, setResult] = useState<{ sessionId: number; rows: QueryRow[] } | null>(null);
  const [querying, setQuerying] = useState(false);
  const queries = result?.sessionId === sessionId ? result.rows : null;
  const heard = queries?.some((q) => q.raw.length > 0);
  const query = async () => {
    if (!target) {
      return;
    }
    setQuerying(true);
    try {
      await queryBoard(target, (rows) => setResult({ sessionId: target.sessionId, rows }));
    } finally {
      setQuerying(false);
    }
  };
  return (
    <section className="liquid glass-card card">
      <details className="card-fold">
        <summary>{t('sound.advanced')}</summary>
        <p className="lead">{t('sound.advancedLead')}</p>
        <div className="field-row">
          <label className="field">
            <span>{t('sound.byNumber')}</span>
            <span className="inline">
              <input className="input narrow" inputMode="numeric" value={number} aria-invalid={!okNumber} onChange={(e) => setNumber(e.target.value)} />
              <button className="btn btn-glass" disabled={disabled || !okNumber} onClick={() => target && void playSound(target, n)}>
                {t('sound.play')}
              </button>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={debug.noChecksum} disabled={disabled} onChange={(e) => debug.setNoChecksum(e.target.checked)} />
            {t('sound.noChecksum')}
          </label>
          <label className="check">
            <input type="checkbox" checked={debug.ack} disabled={disabled} onChange={(e) => debug.setAck(e.target.checked)} />
            {t('sound.ack')}
          </label>
          <button className="btn btn-glass" disabled={disabled || querying} onClick={() => void query()}>
            {querying ? t('sound.querying') : t('sound.query')}
          </button>
        </div>
        <p className="sub">{t('sound.byNumberHint')}</p>
        {s.sent && (
          <p className="sub mono">
            {t('sound.frame')}: {spaced(s.sent.frame)}
          </p>
        )}
        {queries && (
          <dl className="kv spaced">
            {queries.map((q) => (
              <div key={q.command} className="contents">
                <dt>
                  {t(`audioQuery.${q.command}` as SoundKey)} <span className="mono">0x{q.command.toString(16).toUpperCase()}</span>
                </dt>
                <dd>{q.answers.length ? q.answers.map((a) => a.parameter).join(', ') : q.raw.length ? spaced(q.raw) : t('sound.noAnswer')}</dd>
              </div>
            ))}
          </dl>
        )}
        {queries && !querying && !heard && <p className="sub warn-text spaced">{t('sound.heardNothing')}</p>}
      </details>
    </section>
  );
}

export function SoundPage() {
  const { t } = useSoundT();
  const blocker = useActionBlocker(soundRule);
  const { session, sessionId } = useSession();
  // 排查用的两个开关：这一页上的，离开就恢复默认；发命令时经 target.flags 带上
  const [noChecksum, setNoChecksum] = useState(false);
  const [ack, setAck] = useState(false);
  const target = useMemo(
    () => (session ? { link: soundLink(session), sessionId, flags: flagsOf(noChecksum, ack) } : null),
    [session, sessionId, noChecksum, ack],
  );
  const s = viewOf(useSound(), sessionId);
  const disabled = blocker !== null || !target;
  const connected = !!session && blocker === null;
  return (
    <div className="grid">
      {session && blocker && blocker !== 'checking' && <p className="banner warn">{t(`blocker.${blocker}` as MessageKey)}</p>}
      <AutoCard key={sessionId} connected={session && blocker === 'checking' ? null : connected} />
      <LibraryCard s={s} target={connected ? target : null} disabled={disabled} />
      {session && <TroubleshootCard s={s} target={target} disabled={disabled} sessionId={sessionId} debug={{ noChecksum, ack, setNoChecksum, setAck }} />}
    </div>
  );
}
