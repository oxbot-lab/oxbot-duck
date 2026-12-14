// 每个动作的配音：板上装着的每个动作，在它有的几个时刻（开始、做完；张嘴的有嘴闭上；按住开关的有
// 按住、松开）选最多三段叫声，到了那个时刻在这几段里轮着放；一段都不选就是不配。存在机器鸭上，改了马上存（只在松力时），不用重装模型；
// 配音跟着模型走：模型装到别的位置配音跟过去，没设过的模型不配音。从模型库装的、没设过的动作，
// 模型页装好时配上它推荐的那几段（预设混搭）；"按推荐填"随时填回去。
// 字节在 src/protocol/motionCues.ts；动作是哪几个、叫什么从模型页的读数来。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { failureOf } from '../../protocol/errors';
import { Op } from '../../protocol/commands';
import type { CueMoment, Cues, CueTable } from '../../protocol/motionCues';
import { CUE_TRACKS, cueMomentsOf, cuesRequest, CueSource, decodeCues, sameCues } from '../../protocol/motionCues';
import { isLimp } from '../../protocol/status';
import { useDuckState, useSession } from '../../services';
import { ACTION_SLOTS, recommendedCues, slotName, SlotState, useModelInfos } from '../models';
import type { SoundKey } from './strings';
import type { Track } from './tracks';
import { CALL_KINDS, trackByNumber, trackUrl, variantOf } from './tracks';

/** 配音表的缓存，键里带着这次连接 */
const cuesKey = (sessionId: number) => ['sound', 'cues', sessionId] as const;

export function MotionCues() {
  const { t, failure } = useT<SoundKey>('sound');
  const { t: tAll } = useT();
  const { session, sessionId } = useSession();
  const client = useQueryClient();
  const supported = useDuckState((d) => (d.info?.commands[Op.SOUND] ?? 0) >= 1);
  const limp = useDuckState((d) => !!d.status && isLimp(d.status));
  const infos = useModelInfos().data?.infos;
  const table = useQuery({
    queryKey: cuesKey(sessionId),
    enabled: !!session && supported,
    staleTime: 0, // 模型页装了动作会改它：每次打开都重读
    queryFn: async () => {
      if (!session) {
        throw new Error('not connected');
      }
      return decodeCues(await session.request(Op.SOUND, cuesRequest.read()));
    },
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const player = useRef<HTMLAudioElement>(null);
  if (!session || !supported) {
    return null;
  }
  const data = table.data;
  const slots = ACTION_SLOTS.filter((slot) => infos?.[slot]?.slot_state === SlotState.HAS_MODEL);
  const nameOf = (slot: number) => {
    const name = slotName(infos?.[slot], slot);
    return name.kind === 'action' ? tAll(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : t('cues.slot', { n: slot });
  };
  // 一段叫什么：类别，那类有好几段时加上第几段（"打招呼 6"）
  const callName = (track: Track) => {
    const kind = t(`kind.${track.kind}` as SoundKey);
    const n = variantOf(track);
    return n ? `${kind} ${n}` : kind;
  };
  const save = async (current: CueTable, slot: number, cues: Cues) => {
    setSaving(true);
    setError('');
    try {
      const all = current.cues.map((c, i) => (i === slot ? cues : c));
      client.setQueryData(cuesKey(sessionId), decodeCues(await session.request(Op.SOUND, cuesRequest.save(all))));
    } catch (e) {
      setError(failure(failureOf(e)));
    } finally {
      setSaving(false);
    }
  };
  // 一个时刻的第 index 段换成 track（0：去掉这段，后面的往前挪）
  const pick = (current: CueTable, slot: number, moment: CueMoment, index: number, track: number) => {
    const picks = [...current.cues[slot]![moment]];
    if (track === 0) {
      picks.splice(index, 1);
    } else {
      picks[index] = track;
    }
    void save(current, slot, { ...current.cues[slot]!, [moment]: picks });
  };
  // 在电脑上试听这一段
  const preview = (n: number) => {
    const track = trackByNumber(n);
    if (!track || !player.current) {
      return;
    }
    player.current.src = trackUrl(track);
    player.current.volume = 0.1;
    void player.current.play().catch(() => {});
  };
  return (
    <section className="cue-section">
      <h3>{t('cues.title')}</h3>
      <p className="sub">{t('cues.lead')}</p>
      {data?.source === CueSource.DAMAGED && <p className="sub warn-text">{t('cues.damaged')}</p>}
      {data?.source === CueSource.NO_FLASH && <p className="sub warn-text">{t('cues.noFlash')}</p>}
      {!data && <p className="sub">{table.error ? String(table.error) : t('cues.loading')}</p>}
      {data && infos && slots.length === 0 && <p className="sub">{t('cues.noActions')}</p>}
      {data && (
        <div className="switch-rows">
          {slots.map((slot) => {
            const recommended = recommendedCues(infos?.[slot]);
            const cues = data.cues[slot]!;
            return (
              <div className="switch-row cue-row" key={slot}>
                <span className="switch-name">
                  <strong>{nameOf(slot)}</strong>
                  {recommended && (
                    <button className="chip" disabled={saving || !limp || sameCues(cues, recommended)} onClick={() => void save(data, slot, recommended)}>
                      {t('cues.recommended')}
                    </button>
                  )}
                </span>
                <span className="cue-moments">
                  {cueMomentsOf(infos![slot]!).map((moment) => {
                    const picks = cues[moment];
                    const label = `${nameOf(slot)} ${t(`cues.moment.${moment}` as SoundKey)}`;
                    // 选了的几段，再加一个空的（还没选满时）
                    const shown = picks.length < CUE_TRACKS ? [...picks, 0] : picks;
                    return (
                      <span key={moment} className="cue-moment">
                        <span className="sub">{t(`cues.moment.${moment}` as SoundKey)}</span>
                        <span className="cue-picks">
                          {shown.map((n, i) => (
                            <span key={i} className="cue-pick">
                              <select
                                className="input"
                                value={n}
                                disabled={saving || !limp}
                                aria-label={`${label} ${i + 1}`}
                                onChange={(e) => pick(data, slot, moment, i, Number(e.target.value))}
                              >
                                <option value={0}>{n !== 0 ? t('cues.remove') : picks.length === 0 ? t('cues.none') : t('cues.more')}</option>
                                {CALL_KINDS.map(({ kind, calls }) => (
                                  <optgroup key={kind} label={t(`kind.${kind}` as SoundKey)}>
                                    {calls.map((track) => (
                                      <option key={track.track} value={track.track} disabled={track.track !== n && picks.includes(track.track)}>
                                        {callName(track)}
                                      </option>
                                    ))}
                                  </optgroup>
                                ))}
                              </select>
                              {n !== 0 && (
                                <button className="chip" aria-label={`${t('cues.preview')} ${label} ${i + 1}`} title={t('cues.preview')} onClick={() => preview(n)}>
                                  ▶
                                </button>
                              )}
                            </span>
                          ))}
                        </span>
                      </span>
                    );
                  })}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {error && <p className="bad-text" role="alert">{error}</p>}
      <audio ref={player} preload="none" hidden />
    </section>
  );
}
