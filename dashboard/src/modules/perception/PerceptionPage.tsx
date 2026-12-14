// Hardware sections embedded in the control page for an RK3566 companion.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { isLimp } from '../../protocol/status';
import { useDuckState, useServices, useSession } from '../../services';
import type { CompanionAudioInfo, CompanionCameraInfo, CompanionTofStatus, RecordingMeta, WifiNetworkItem } from './logic';
import {
  companionRecordingUrl,
  companionSnapshotUrl,
  companionStreamUrl,
  DEFAULT_TOF_ROTATION,
  formatCompanionHost,
  forwardObstacleMm,
  isValidTofZone,
  nextRotation,
  normalizeRotation,
  OBSTACLE_WARN_MM,
  tofZoneTone,
} from './logic';
import { useCompanionHealth, useCompanionTof } from './queries';
import type { PerceptionKey } from './strings';

const usePerceptionT = () => useT<PerceptionKey>('perception');

export function PerceptionPage({ visible = true }: { visible?: boolean }) {
  const { session, sessionId } = useSession();
  if (!visible || !session?.companion) return null;
  return <CompanionControls key={sessionId} />;
}

function CompanionControls() {
  const { t } = usePerceptionT();
  const { session, sessionId } = useSession();
  const services = useServices();
  const qc = useQueryClient();
  const limp = useDuckState((s) => s.status === null || isLimp(s.status));
  const companion = session?.companion ?? null;

  const healthQ = useCompanionHealth(!!companion);
  const health = healthQ.data;
  const cameraAvailable = health?.camera?.available === true;
  const tofAvailable = health?.tof?.alive === true;
  const tofQ = useCompanionTof(tofAvailable && health?.tof?.ranging === true);

  const [streamOn, setStreamOn] = useState(true);
  const [streamEpoch, setStreamEpoch] = useState(1);
  const [streamReady, setStreamReady] = useState(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [bleSnap, setBleSnap] = useState<string | null>(null);
  const [snapping, setSnapping] = useState(false);

  useEffect(() => {
    return () => {
      if (retryTimer.current !== null) {
        clearTimeout(retryTimer.current);
      }
    };
  }, [cameraAvailable]);

  const [tofBusy, setTofBusy] = useState(false);
  const [recBusy, setRecBusy] = useState(false);
  const [localRec, setLocalRec] = useState<RecordingMeta | null>(null);
  const [volDraft, setVolDraft] = useState<number | null>(null);

  const [networks, setNetworks] = useState<WifiNetworkItem[] | null>(null);
  const [scanningWifi, setScanningWifi] = useState(false);
  const [ssidInput, setSsidInput] = useState('');
  const [pwdInput, setPwdInput] = useState('');
  const [connectingWifi, setConnectingWifi] = useState(false);
  const [wifiDoneMsg, setWifiDoneMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  if (!companion || !health) return null;

  const tof = tofQ.data && tofQ.dataUpdatedAt > healthQ.dataUpdatedAt ? tofQ.data : health.tof;
  const audio: CompanionAudioInfo | undefined = health?.audio;
  // Old gateways omit the presence flags. A registered card or active SSID
  // still provides evidence; an IP address alone could be Ethernet.
  const hasAudio = audio?.available ?? !!audio?.card;
  const hasWifi = health.system.wifi_available ?? (health.system.wifi_ssid != null || health.system.wifi_signal != null);
  const httpBase = companion.httpBase;
  const isLan = companion.kind === 'lan';
  const primaryIp = health?.system.ips[0] ?? null;
  const lanTarget = primaryIp ? `${primaryIp}:${health?.system.http_port ?? 8080}` : null;

  const runAction = async (fn: () => Promise<void>) => {
    setActionErr(null);
    try {
      await fn();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleTof = (enabled: boolean, resolution = tof?.resolution ?? 4, rotation?: number) =>
    runAction(async () => {
      setTofBusy(true);
      try {
        const next = await companion.call<CompanionTofStatus>('tof_config', {
          enabled,
          resolution,
          hz: 15,
          ...(rotation !== undefined ? { rotation } : {}),
        });
        qc.setQueryData(['perception', 'tof', sessionId], next);
        await healthQ.refetch();
      } finally {
        setTofBusy(false);
      }
    });

  const rotateCamera = (currentDeg: number) =>
    runAction(async () => {
      const nextDeg = nextRotation(currentDeg);
      await companion.call<CompanionCameraInfo>('camera_config', { rotation: nextDeg });
      await healthQ.refetch();
    });

  const scheduleStreamRetry = () => {
    setStreamReady(false);
    if (retryTimer.current !== null) {
      clearTimeout(retryTimer.current);
    }
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      setStreamEpoch((n) => n + 1);
    }, 1800);
  };

  const takeSnapshot = () =>
    runAction(async () => {
      if (httpBase) {
        const url = companionSnapshotUrl(httpBase, Date.now());
        if (url) {
          window.open(url, '_blank', 'noopener');
        }
        return;
      }
      setSnapping(true);
      try {
        const snap = await companion.call<{ bytes: number; jpeg_b64: string }>('camera_snapshot', { width: 640, height: 480 });
        if (snap.jpeg_b64) {
          setBleSnap(`data:image/jpeg;base64,${snap.jpeg_b64}`);
        }
      } finally {
        setSnapping(false);
      }
    });

  const setAudioConfig = (patch: { volume?: number; cue_follower?: boolean }) =>
    runAction(async () => {
      await companion.call('audio_config', patch);
      await healthQ.refetch();
    });

  const playTrack = (track?: number) =>
    runAction(async () => {
      await companion.call('audio_play', track === undefined ? { stop: true } : { track });
    });

  const recordSample = () =>
    runAction(async () => {
      setRecBusy(true);
      try {
        const meta = await companion.call<RecordingMeta>('audio_record', { seconds: 4.0, auto_replay: false });
        setLocalRec(meta);
        await healthQ.refetch();
      } finally {
        setRecBusy(false);
      }
    });

  const replayBoard = () =>
    runAction(async () => {
      await companion.call('audio_replay');
    });

  const scanWifi = () =>
    runAction(async () => {
      setScanningWifi(true);
      try {
        const res = await companion.call<{ networks: WifiNetworkItem[] }>('wifi_scan');
        setNetworks(res.networks);
        const firstInactive = res.networks.find((n) => !n.active);
        if (!ssidInput && firstInactive) {
          setSsidInput(firstInactive.ssid);
        }
      } finally {
        setScanningWifi(false);
      }
    });

  const joinWifi = () =>
    runAction(async () => {
      if (!ssidInput.trim()) {
        return;
      }
      setConnectingWifi(true);
      setWifiDoneMsg(null);
      try {
        const st = await companion.call<{ ssid: string | null; ips: string[] }>('wifi_connect', {
          ssid: ssidInput.trim(),
          password: pwdInput,
        });
        setPwdInput('');
        await healthQ.refetch();
        setWifiDoneMsg(t('wifi.ok', { ssid: st.ssid ?? ssidInput.trim(), ip: st.ips[0] ?? '—' }));
      } finally {
        setConnectingWifi(false);
      }
    });

  const streamUrl = cameraAvailable && streamOn ? companionStreamUrl(httpBase, streamEpoch) : null;
  const camRot = normalizeRotation(health.camera?.rotation);
  const camPortrait = camRot === 90 || camRot === 270;
  const tofRot = normalizeRotation(tof?.rotation ?? tof?.frame?.rotation, DEFAULT_TOF_ROTATION);
  const aheadMm = forwardObstacleMm(tof);
  const recMeta = localRec ?? audio?.last_recording ?? null;
  const recAudioUrl = recMeta ? companionRecordingUrl(httpBase, recMeta.recorded_at) : null;
  const currentVol = volDraft ?? audio?.volume ?? 24;

  return (
    <section className="liquid glass-card card head-kit" aria-labelledby="head-kit-title">
      <header className="head-kit-header">
        <h2 id="head-kit-title">{t('kit.title')}</h2>
        {tof?.ranging && aheadMm !== null && (
          <span className={`tag inline-tag ${aheadMm <= OBSTACLE_WARN_MM ? 'bad' : 'ok'}`}>
            {aheadMm <= OBSTACLE_WARN_MM ? t('tof.obstacle', { mm: aheadMm }) : t('tof.nearest', { mm: aheadMm })}
          </span>
        )}
      </header>
      {actionErr && (
        <div className="banner error" role="alert">
          <span className="grow">{t('error.action', { error: actionErr })}</span>
          <button className="btn btn-quiet" onClick={() => setActionErr(null)}>
            ×
          </button>
        </div>
      )}

      {(cameraAvailable || tofAvailable) && (
        <div className="head-kit-previews">
          {cameraAvailable && (
            <div className="head-kit-preview">
              <h3>{t('kit.camera')}</h3>
              {streamUrl ? (
                <div className={`camera-stage${camPortrait ? ' portrait' : ''}`}>
                  <img
                    className={`camera-feed rot-${camRot}`}
                    src={streamUrl}
                    alt={t('cam.title')}
                    onLoad={() => setStreamReady(true)}
                    onError={() => scheduleStreamRetry()}
                  />
                  {!streamReady && <span className="camera-status-pill">{t('cam.reconnecting')}</span>}
                </div>
              ) : httpBase ? (
                <div className="camera-stage empty-stage">
                  <p className="sub">{t('cam.paused')}</p>
                </div>
              ) : bleSnap ? (
                <div className={`camera-stage${camPortrait ? ' portrait' : ''}`}>
                  <img className={`camera-feed rot-${camRot}`} src={bleSnap} alt={t('cam.title')} />
                </div>
              ) : (
                <div className="camera-stage empty-stage">
                  <p className="sub">{t(isLan ? 'cam.demoHint' : 'cam.bleHint')}</p>
                </div>
              )}
            </div>
          )}
          {tofAvailable && (
            <div className="head-kit-preview">
              <h3>{t('kit.tof')}</h3>
              {tof?.ranging && tof.frame ? (
                <div className={`tof-grid res-${tof.frame.resolution === 8 ? 8 : 4} spaced`} role="grid" aria-label={t('tof.title')}>
                  {tof.frame.distances_mm.map((mm, idx) => {
                    const st = tof.frame!.statuses[idx];
                    const valid = isValidTofZone(mm, st);
                    const tone = tofZoneTone(mm, st);
                    return (
                      <div key={idx} className={`tof-cell ${tone}`} role="gridcell">
                        {valid ? mm : t('tof.noEcho')}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="camera-stage empty-stage spaced">
                  <p className="sub">{t('tof.idle')}</p>
                </div>
              )}
              {!tof?.ranging && <button type="button" className="btn btn-glass" disabled={tofBusy}
                onClick={() => void toggleTof(true, tof?.resolution ?? 4)}>{t('tof.start')}</button>}
            </div>
          )}
        </div>
      )}
      <details className="head-kit-settings">
        <summary>{t('kit.settings')}</summary>
        <div className="head-kit-tools">
          <section>
            <div className="card-head">
              <div>
                <h3>{t('sys.title')}</h3>
              </div>
              {!isLan && lanTarget && (
                <button className="btn btn-primary" onClick={() => void services.connectLan(lanTarget)}>
                  {t('sys.upgradeLan', { ip: lanTarget })}
                </button>
              )}
            </div>
            <div className="grid grid-3">
              <div>
                <p className="label">{t('sys.host')}</p>
                <p className="value">{formatCompanionHost(health?.system.hostname)}</p>
                <p className="sub">
                  {[health.system.wifi_ssid, primaryIp].filter(Boolean).join(' · ')}
                </p>
              </div>
              <div>
                <p className="label">{t('sys.temp')}</p>
                <p className="value">
                  {health?.system.temp_c != null ? t('sys.tempVal', { temp: health.system.temp_c.toFixed(1) }) : '—'}
                </p>
                <p className="sub">
                  {t('sys.freqVal', {
                    cpu: health?.system.cpu_mhz ?? '—',
                    npu: health?.system.npu_mhz ?? '—',
                  })}
                </p>
              </div>
              <div>
                <p className="label">{t('sys.uart')}</p>
                <p className="value ok">
                  {health?.uart.rtt_ms != null ? t('sys.uartOk', { rtt: health.uart.rtt_ms.toFixed(2) }) : t('sys.uartIdle')}
                </p>
                <p className="sub">
                  {t('sys.uartFrames', {
                    port: health?.uart.port ?? '/dev/ttyS4',
                    ok: health?.uart.requests_ok ?? 0,
                    err: health?.uart.requests_err ?? 0,
                  })}
                </p>
              </div>
            </div>
          </section>
          {cameraAvailable && (
            <section>
              <h3>{t('cam.title')}</h3>
              <div className="field-row">
                {httpBase && (
                  <button
                    className="btn btn-glass"
                    onClick={() => {
                      if (retryTimer.current !== null) {
                        clearTimeout(retryTimer.current);
                        retryTimer.current = null;
                      }
                      setStreamReady(false);
                      setStreamOn((v) => !v);
                      setStreamEpoch((n) => n + 1);
                    }}
                  >
                    {t(streamOn ? 'cam.stop' : 'cam.start')}
                  </button>
                )}
                <button
                  className="btn btn-quiet"
                  type="button"
                  aria-label={`${t('cam.title')} · ${t('cam.rotate', { deg: camRot })}`}
                  onClick={() => void rotateCamera(camRot)}
                >
                  {t('cam.rotate', { deg: camRot })}
                </button>
                <button
                  className="btn btn-quiet"
                  disabled={snapping || (session?.port === 'lan' && !httpBase)}
                  onClick={() => void takeSnapshot()}
                >
                  {t(snapping ? 'cam.snapping' : 'cam.snap')}
                </button>
              </div>
            </section>
          )}
          {tofAvailable && (
            <section>
              <h3>{t('tof.title')}</h3>
              <div className="field-row center">
                <div className="seg" role="group" aria-label={t('tof.title')}>
                  <button
                    type="button"
                    aria-pressed={(tof?.resolution ?? 4) === 4}
                    disabled={tofBusy}
                    onClick={() => void toggleTof(true, 4)}
                  >
                    {t('tof.res4')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={tof?.resolution === 8}
                    disabled={tofBusy}
                    onClick={() => void toggleTof(true, 8)}
                  >
                    {t('tof.res8')}
                  </button>
                </div>
                <button
                  className="btn btn-quiet"
                  type="button"
                  aria-label={`${t('tof.title')} · ${t('tof.rotate', { deg: tofRot })}`}
                  disabled={tofBusy}
                  onClick={() => void toggleTof(tof?.ranging ?? false, tof?.resolution ?? 4, nextRotation(tofRot))}
                >
                  {t('tof.rotate', { deg: tofRot })}
                </button>
              </div>
              {tof?.ranging && (
                <button className="btn btn-glass" disabled={tofBusy} onClick={() => void toggleTof(false)}>
                  {t('tof.stop')}
                </button>
              )}
              <div className="tof-legend">
                <span className="tof-cell danger">{t('tof.legendDanger')}</span>
                <span className="tof-cell near">{t('tof.legendNear')}</span>
                <span className="tof-cell mid">{t('tof.legendMid')}</span>
                <span className="tof-cell far">{t('tof.legendFar')}</span>
                <span className="tof-cell invalid">{t('tof.legendNone')}</span>
              </div>
              <p className="sub">{t('tof.legendNote')}</p>
            </section>
          )}
          {/* 4. ReSpeaker 双麦风扇降噪收音与板载声卡 */}
          {hasAudio && (
            <section>
              <h3>{t('audio.title')}</h3>
              <p className="lead">{t('audio.lead')}</p>
              <div className="field-row center">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={audio?.cue_follower ?? true}
                    onChange={(e) => void setAudioConfig({ cue_follower: e.target.checked })}
                  />
                  <span>{t('audio.cueFollow')}</span>
                </label>
                <label className="field volume">
                  <span>
                    {t('audio.volume')}
                    <strong>{currentVol} / 30</strong>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={30}
                    value={currentVol}
                    onChange={(e) => setVolDraft(Number(e.target.value))}
                    onPointerUp={() => {
                      if (volDraft !== null) {
                        const v = volDraft;
                        setVolDraft(null);
                        void setAudioConfig({ volume: v });
                      }
                    }}
                    onKeyUp={() => {
                      if (volDraft !== null) {
                        const v = volDraft;
                        setVolDraft(null);
                        void setAudioConfig({ volume: v });
                      }
                    }}
                  />
                </label>
              </div>

              <div className="chips spaced">
                {[9, 14, 22, 28].map((n) => (
                  <button key={n} type="button" className="chip" onClick={() => void playTrack(n)}>
                    {t('audio.quickPlay', { n })}
                  </button>
                ))}
                <button type="button" className="chip" onClick={() => void playTrack()}>
                  {t('audio.stopPlay')}
                </button>
              </div>

              <h3>{t('audio.recTitle')}</h3>
              <p className="sub">{t('audio.recHint')}</p>
              <div className="field-row actions center">
                <button className="btn btn-primary" disabled={recBusy || audio?.recording_busy} onClick={() => void recordSample()}>
                  {(recBusy || audio?.recording_busy) && <span className="spinner" />}
                  {t(recBusy || audio?.recording_busy ? 'audio.recBusy' : 'audio.recStart')}
                </button>
                {recMeta && (
                  <button className="btn btn-glass" disabled={recBusy} onClick={() => void replayBoard()}>
                    {t('audio.recReplayBoard')}
                  </button>
                )}
                {recAudioUrl && <audio className="rec-player" controls src={recAudioUrl} />}
              </div>
              {recMeta && (
                <p className="sub spaced">
                  {t('audio.recStats', {
                    sec: recMeta.duration_s.toFixed(1),
                    peak: recMeta.peak_dbfs.toFixed(1),
                    rms: recMeta.rms_dbfs.toFixed(1),
                  })}
                </p>
              )}
            </section>
          )}

          {/* 5. RK3566 Wi-Fi 扫描与配网 */}
          {hasWifi && (
            <section>
              <div className="card-head">
                <div>
                  <h3>{t('wifi.title')}</h3>
                  <p className="lead">{t('wifi.lead')}</p>
                </div>
                <button className="btn btn-glass" disabled={scanningWifi} onClick={() => void scanWifi()}>
                  {scanningWifi && <span className="spinner" />}
                  {t(scanningWifi ? 'wifi.scanning' : 'wifi.scan')}
                </button>
              </div>

              <dl className="kv">
                <dt>{t('wifi.current')}</dt>
                <dd>
                  {health?.system.wifi_ssid
                    ? t('wifi.connectedTo', {
                        ssid: health.system.wifi_ssid,
                        signal: health.system.wifi_signal ?? '—',
                        ip: primaryIp ?? '—',
                      })
                    : t('wifi.disconnected')}
                </dd>
              </dl>

              {networks && networks.length > 0 && (
                <div className="chips spaced">
                  {networks.map((net) => (
                    <button
                      key={net.ssid}
                      type="button"
                      className="chip"
                      aria-pressed={ssidInput === net.ssid}
                      onClick={() => setSsidInput(net.ssid)}
                    >
                      <span>{net.ssid}</span>
                      <span className="variant">{`${net.signal}%${net.active ? ' · ★' : ''}`}</span>
                    </button>
                  ))}
                </div>
              )}

              {!limp && <p className="banner warn spaced">{t('wifi.limpHint')}</p>}
              {wifiDoneMsg && <p className="banner ok spaced">{wifiDoneMsg}</p>}

              <form
                className="field-row actions"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (limp && !connectingWifi && ssidInput.trim()) {
                    void joinWifi();
                  }
                }}
              >
                <label className="field">
                  <span>{t('wifi.ssid')}</span>
                  <input
                    className="input lan-input"
                    type="text"
                    value={ssidInput}
                    disabled={!limp || connectingWifi}
                    placeholder={t('wifi.ssidPlaceholder')}
                    onChange={(e) => setSsidInput(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>{t('wifi.password')}</span>
                  <input
                    className="input lan-input"
                    type="password"
                    value={pwdInput}
                    disabled={!limp || connectingWifi}
                    placeholder={t('wifi.passwordPlaceholder')}
                    onChange={(e) => setPwdInput(e.target.value)}
                  />
                </label>
                <button className="btn btn-primary" type="submit" disabled={!limp || connectingWifi || !ssidInput.trim()}>
                  {connectingWifi && <span className="spinner" />}
                  {t(connectingWifi ? 'wifi.connecting' : 'wifi.connect')}
                </button>
              </form>
            </section>
          )}
        </div>
      </details>
    </section>
  );
}
