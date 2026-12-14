// 遥控器页上的"换开关"：板上装着的每个动作用遥控器的哪个通道，也可以不用开关（SWITCHES）。
// 动作是哪几个、叫什么从模型页的读数来（每个位置装着什么）；摔倒以后自动做的动作没有开关，不列出来。
// 每个动作一个下拉框，旁边实时显示那个通道的开关是开是关，拨一下就知道选没选对；
// 保存以后马上生效，之后每个开关都要先拨关、再拨开才算数。
// 读、存用 TanStack Query（queries.ts），判断在 logic.ts；这里只留没保存的草稿。

import { useState } from 'react';
import { locksPage } from '../../capabilities/capabilities';
import type { MessageKey } from '../../i18n';
import { useT } from '../../i18n';
import { useDuckState } from '../../services';
import { useActionBlocker } from '../../services/facts';
import { ACTION_SLOTS, byHand, recommendedChannel, slotName, SlotState, useModelInfos } from '../models';
import { fillRecommended, hiddenChannels, isChanged, readFailure, saveNote, visibleChoice } from './logic';
import type { SwitchChoice } from './protocol';
import { channelOf, choiceProblem, currentSwitches, FIXED_CHANNELS, SWITCH_UP_US, withChannel } from './protocol';
import { useSwitches, useSaveSwitches } from './queries';
import { switchesRule } from './rule';
import type { ReceiverKey } from './strings';

const useReceiverT = () => useT<ReceiverKey>('receiver');

function LiveChip({ channel }: { channel: number }) {
  const { t } = useT();
  const us = useDuckState((s) => s.rc?.channels_us?.[channel - 1] ?? null);
  if (us === null) {
    return <span className="tag">—</span>;
  }
  const on = us > SWITCH_UP_US;
  return (
    <span className={`tag ${on ? 'ok' : ''}`} title={`${us} µs`}>
      {t(on ? 'switch.on' : 'switch.off')} · {us}
    </span>
  );
}

/** 遥控器的通道由页面读（ReceiverPage 的 want('rc')），这里实时显示开关拨到了哪 */
export function SwitchesCard() {
  const { t, tc, why, lang, noteVars } = useReceiverT();
  const { t: tAll } = useT();
  const blocker = useActionBlocker(switchesRule);
  const infos = useModelInfos().data?.infos;
  const controls = useSwitches();
  const save = useSaveSwitches();
  const info = controls.data;
  const failed = controls.error ? readFailure(controls.error) : null;
  const saving = save.isPending;
  // 没保存的草稿；null 是没改过，显示板子上现在的
  const [draft, setDraft] = useState<SwitchChoice | null>(null);
  // 上一次保存的结果；改了选择就清掉（save.reset()）
  const note = saveNote(save.data, save.error);

  if (!info) {
    // 这个固件没有 SWITCHES 时不读（useSwitches），一直不会有数据：说原因，不一直"正在读取"
    const cannotRead = locksPage(blocker) ? tAll(`blocker.${blocker}` as MessageKey) : null;
    return (
      <section className="liquid glass-card card">
        <h2>{t('controls.title')}</h2>
        <p className="lead">
          {failed ? t(failed.key, failed.reason && { reason: why(failed.reason) }) : (cannotRead ?? t('controls.reading'))}
        </p>
        {/* 读失败（没回复、主控板说不行）：能再读一次。固件没有这条命令时再读也没用，不给 */}
        {failed && failed.key !== 'controls.readFailed' && (
          <button className="btn btn-glass" disabled={controls.isFetching} onClick={() => void controls.refetch()}>
            {t('controls.reread')}
          </button>
        )}
      </section>
    );
  }

  // 装着手动的动作的位置
  const slots = ACTION_SLOTS.filter((slot) => infos?.[slot]?.slot_state === SlotState.HAS_MODEL && byHand(infos[slot]));
  const nameOf = (slot: number) => {
    const name = slotName(infos?.[slot], slot);
    return name.kind === 'action' ? tAll(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : t('controls.slot', { n: slot });
  };
  const current = currentSwitches(info);
  // 没装手动动作的位置不显示，它们留着的通道不算数（模型页读到以后才知道哪些位置显示）
  const choice = infos ? visibleChoice(draft ?? current, slots) : (draft ?? current);
  const hidden = infos ? hiddenChannels(info, slots) : [];
  const problem = choiceProblem(choice, info.allowed);
  const changed = isChanged(info, choice);
  const choose = (next: SwitchChoice | null) => {
    save.reset();
    setDraft(next);
  };
  const set = (slot: number, channel: number) => choose(withChannel(choice, slot, channel));

  // 存成功以后缓存换成板子的回复（queries.ts），草稿清掉，显示的就是存进去的
  const saveChoice = () => {
    if (!problem) {
      save.mutate(choice, { onSuccess: () => setDraft(null) });
    }
  };

  // 模型库里的动作推荐的开关（开关跟着模型走，没有按位置的默认）
  const recommended = (slot: number) => recommendedChannel(infos?.[slot]);
  const fixed = Object.entries(FIXED_CHANNELS)
    .map(([ch, role]) => `CH${ch} ${t(`remote.${role}` as ReceiverKey)}`)
    .join(' · ');

  return (
    <section className="liquid glass-card card">
      <h2>{t('controls.title')}</h2>
      <p className="lead">{t('controls.hint')}</p>
      {blocker && blocker !== 'checking' && <p className="sub warn-text">{t(`blocker.${blocker}` as MessageKey)}</p>}
      {infos && slots.length === 0 && <p className="sub">{t('controls.noActions')}</p>}
      <div className="switch-rows">
        {slots.map((slot) => {
          // 别的动作用着的通道：选项上写出是哪个动作在用
          const taken = (n: number) => {
            const other = slots.find((s) => s !== slot && channelOf(choice, s) === n);
            if (other === undefined) {
              return '';
            }
            const note = t('controls.taken', { name: nameOf(other) });
            return lang === 'zh' ? `（${note}）` : ` (${note})`;
          };
          const ch = channelOf(choice, slot);
          const was = channelOf(current, slot);
          const chText = (n: number) => (n === 0 ? t('controls.none') : `CH${n}`);
          return (
            <label className="switch-row" key={slot}>
              <span className="switch-name">
                <strong>{nameOf(slot)}</strong>
                {recommended(slot) !== 0 && <span className="sub">{t('controls.recommendedOne', { ch: chText(recommended(slot)) })}</span>}
              </span>
              <select className="input" value={ch} disabled={saving} onChange={(e) => set(slot, Number(e.target.value))}>
                <option value={0}>{t('controls.none')}</option>
                {info.allowed.map((n) => (
                  <option key={n} value={n}>
                    CH{n}
                    {taken(n)}
                  </option>
                ))}
              </select>
              {ch !== 0 ? <LiveChip channel={ch} /> : <span className="tag">—</span>}
              {ch !== was && <span className="tag warn">{t('controls.was', { ch: chText(was) })}</span>}
            </label>
          );
        })}
      </div>
      {hidden.length > 0 && (
        <p className="sub warn-text spaced">
          {t('controls.hiddenCleared', { list: hidden.map((n) => `CH${n}`).join(' · ') })}
        </p>
      )}
      {problem && <p className="bad-text spaced">{t(`controlsProblem.${problem}` as ReceiverKey)}</p>}
      <div className="field-row actions">
        <button className="btn btn-primary" disabled={!changed || !!problem || saving || blocker !== null} onClick={saveChoice}>
          {saving ? t('controls.saving') : t('controls.save')}
        </button>
        <button className="btn btn-glass" disabled={saving || !slots.some((slot) => recommended(slot) !== 0)} onClick={() => choose(fillRecommended(choice, slots, recommended))}>
          {t('controls.recommended')}
        </button>
        {changed && (
          <button className="btn btn-quiet" disabled={saving} onClick={() => choose(null)}>
            {t('controls.undo')}
          </button>
        )}
      </div>
      {note && (
        <p className={`banner ${note.tone} spaced`} role={note.tone === 'error' ? 'alert' : 'status'}>
          {t(note.key, noteVars(note))}
        </p>
      )}
      <p className="sub spaced">
        {t('controls.source', { source: tc('controlsSource', info.source, 'state.unknown') })}
      </p>
      <p className="sub">{t('controls.fixed', { list: fixed })}</p>
    </section>
  );
}
