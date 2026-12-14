// 自动配音的设置（SOUND 的 00/01 开关和音量，02/03 连接播报；duck-onboard docs/protocol.md SOUND）：存在机器鸭上，只在松力时能改。

import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import { failureOf } from '../../protocol/errors';
import { Op } from '../../protocol/commands';
import { isLimp } from '../../protocol/status';
import { useDuckState, useSession } from '../../services';
import { DEFAULT_VOLUME, LinkNotice, MAX_VOLUME } from './protocol';
import type { SoundKey } from './strings';

const links = [
  [LinkNotice.Bluetooth, 'sound.linkBluetooth'],
  [LinkNotice.USB, 'sound.linkUsb'],
  [LinkNotice.Remote, 'sound.linkRemote'],
] as const;

export function MotionSoundSettings() {
  const { t, failure } = useT<SoundKey>('sound');
  const { session, sessionId } = useSession();
  const limp = useDuckState((d) => !!d.status && isLimp(d.status));
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [level, setLevel] = useState(DEFAULT_VOLUME);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [linkMask, setLinkMask] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    session?.request(Op.SOUND, Uint8Array.of(0)).then((data) => {
      if (active && data.length === 2) {
        setEnabled(data[0] === 1);
        setLevel(data[1]!);
      }
    }).catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [session, sessionId]);
  useEffect(() => {
    if (!session) return;
    let active = true;
    session.request(Op.SOUND, Uint8Array.of(2)).then((data) => {
      if (active && data.length === 1) setLinkMask(data[0]!);
    }).catch((e: Error) => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [session, sessionId]);
  const run = async (request: Uint8Array, apply: (data: Uint8Array) => void) => {
    if (!session || saving) return;
    setSaving(true);
    setError('');
    try {
      apply(await session.request(Op.SOUND, request));
    } catch (e) {
      setError(failure(failureOf(e)));
    } finally {
      setSaving(false);
    }
  };
  const save = (next: boolean, volume: number) =>
    run(Uint8Array.of(1, Number(next), volume), (data) => {
      setEnabled(data[0] === 1);
      setLevel(data[1]!);
    });
  const saveLinks = (mask: number) =>
    run(Uint8Array.of(3, mask), (data) => {
      if (data.length === 1) setLinkMask(data[0]!);
    });
  const off = saving || !limp;
  return (
    <>
      {enabled === null && linkMask === null && !error && <p className="sub">{t('cues.loading')}</p>}
      {enabled !== null && (
        <div className="field-row">
          <label className="check">
            <input type="checkbox" checked={enabled} disabled={off} onChange={(e) => void save(e.target.checked, level)} />
            {t('sound.auto')}
          </label>
          <label className="inline">
            <span className="sub">{t('sound.autoVolume')}</span>
            <select className="input narrow" value={level} disabled={off} aria-label={t('sound.autoVolume')} onChange={(e) => void save(enabled, Number(e.target.value))}>
              {Array.from({ length: MAX_VOLUME + 1 }, (_, i) => <option key={i} value={i}>{i}</option>)}
            </select>
          </label>
        </div>
      )}
      {linkMask !== null && (
        <div className="field-row actions center">
          <span className="sub">{t('sound.linkNotices')}</span>
          {links.map(([bit, label]) => (
            <label key={bit} className="check">
              <input type="checkbox" checked={(linkMask & bit) !== 0} disabled={off} onChange={(e) => void saveLinks(e.target.checked ? linkMask | bit : linkMask & ~bit)} />
              {t(label)}
            </label>
          ))}
        </div>
      )}
      {!limp && <p className="sub">{t('sound.limpPrefs')}</p>}
      {error && <p className="bad-text" role="alert">{error}</p>}
    </>
  );
}
