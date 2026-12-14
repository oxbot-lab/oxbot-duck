// GPS 插座接什么：语音板、一块开发板、还是不用（AUX_PORT）。
// 板子开机时定一次：保存只是写进片外 Flash，重启以后才用。所以页面上分开显示"现在用的"和"保存的"，
// 两样不一样时一直提示要重启。读、存用 TanStack Query（queries.ts），判断在 logic.ts；页面只留没保存的草稿。

import { useState } from 'react';
import { useT } from '../../i18n';
import { useActionBlocker } from '../../services/facts';
import { isChanged, readFailure, saveNote, waitsForRestart } from './logic';
import type { PortChoice } from './protocol';
import { choiceProblem, inUse, Role, ROLES, savedChoice, withRole } from './protocol';
import { useAuxPort, useSaveAuxPort } from './queries';
import { auxPortRule } from './rule';
import type { AuxPortKey } from './strings';

const useAuxPortT = () => useT<AuxPortKey>('auxPort');

export function AuxPortPage() {
  const { t, tc, why, noteVars } = useAuxPortT();
  const blocker = useActionBlocker(auxPortRule);
  const setting = useAuxPort();
  const save = useSaveAuxPort();
  const info = setting.data;
  const failed = setting.error ? readFailure(setting.error) : null;
  const saving = save.isPending;
  // 没保存的草稿；null 是没改过，显示板子上保存的
  const [draft, setDraft] = useState<PortChoice | null>(null);
  // 上一次保存的结果；改了选择就清掉（save.reset()）
  const note = saveNote(save.data, save.error);

  if (!info) {
    return (
      <section className="liquid glass-card card">
        <h2>{t('port.title')}</h2>
        <p className="lead">
          {failed ? t(failed.key, failed.reason && { reason: why(failed.reason) }) : t('loading')}
        </p>
      </section>
    );
  }

  /** "语音板"，或者"开发板，115200 波特" */
  const describe = (choice: PortChoice): string => {
    const role = tc('role', choice.role, 'role.unknown');
    return choice.role === Role.COMPUTER ? t('port.computerAt', { role, baud: choice.baud }) : role;
  };

  const choice = draft ?? savedChoice(info);
  const problem = choiceProblem(choice, info);
  const changed = isChanged(info, choice);
  const choose = (next: PortChoice | null) => {
    save.reset();
    setDraft(next);
  };

  // 存成功以后缓存换成板子的回复（queries.ts），草稿清掉，显示的就是存进去的
  const saveChoice = () => {
    if (!problem) {
      save.mutate(choice, { onSuccess: () => setDraft(null) });
    }
  };

  return (
    <div className="grid">
      {blocker && blocker !== 'checking' && <p className="banner warn">{t(`blocker.${blocker}` as AuxPortKey)}</p>}
      {waitsForRestart(info) && (
        <p className="banner warn" role="status">
          {t('port.pending', { saved: describe(savedChoice(info)), now: describe(inUse(info)) })}
        </p>
      )}
      <section className="liquid glass-card card">
        <h2>{t('port.title')}</h2>
        <p className="lead">{t('port.hint')}</p>
        <div className="switch-rows">
          <label className="switch-row">
            <span className="switch-name">
              <strong>{t('port.role')}</strong>
            </span>
            <select className="input" value={choice.role} disabled={saving} onChange={(e) => choose(withRole(choice, Number(e.target.value), info))}>
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {t(`role.${role}` as AuxPortKey)}
                </option>
              ))}
            </select>
            <span className="tag">{t('port.now', { now: describe(inUse(info)) })}</span>
          </label>
          {choice.role === Role.COMPUTER && (
            <label className="switch-row">
              <span className="switch-name">
                <strong>{t('port.baud')}</strong>
              </span>
              <select className="input" value={choice.baud} disabled={saving} onChange={(e) => choose({ ...choice, baud: Number(e.target.value) })}>
                {info.bauds.map((baud) => (
                  <option key={baud} value={baud}>
                    {baud}
                  </option>
                ))}
              </select>
              <span className="sub">{t('port.baudHint')}</span>
            </label>
          )}
        </div>
        <p className="sub spaced">{tc('roleHint', choice.role, 'role.unknown')}</p>
        <div className="field-row actions">
          <button className="btn btn-primary" disabled={!changed || !!problem || saving || blocker !== null} onClick={saveChoice}>
            {saving ? t('port.saving') : t('port.save')}
          </button>
          {changed && (
            <button className="btn btn-quiet" disabled={saving} onClick={() => choose(null)}>
              {t('port.undo')}
            </button>
          )}
        </div>
        {/* 保存的结果写在按钮下面。存了、等重启生效时页顶那条已经说了"已保存"，这条不再重复 */}
        {note && !(note.key === 'port.saved' && waitsForRestart(info)) && (
          <p className={`banner ${note.tone} spaced`} role={note.tone === 'error' ? 'alert' : 'status'}>
            {t(note.key, noteVars(note))}
          </p>
        )}
        <p className="sub spaced">
          {t('port.source', { source: tc('source', info.source, 'state.unknown') })}
        </p>
      </section>
    </div>
  );
}
