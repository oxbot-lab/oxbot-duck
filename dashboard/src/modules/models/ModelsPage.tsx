// 模型：板上每个位置装着什么模型（位置 0 是走路，1–14 放动作），从模型库或自己训练的 ONNX 装、换、删。
// 模型库里一个动作可以有很多个模型：每一行一个下拉框挑一个再装，不把模型一个个排出来；下拉框同时显示现在用的是哪个。
// 动作怎么做写在模型文件里：板上的每一行能展开看，说成五个问题的答案；自己训练的网络在"自己训练的动作"里回答这五个问题再装。
// 读板上的位置用 TanStack Query（queries.ts），下载、安装、删除的进度和结果在 store.ts，每一行怎么显示在 logic.ts。
// 装的进度、出的错显示在那一行里（自己训练的，那张卡片上也有），不放在页面顶上。

import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useState } from 'react';
import type { MessageKey } from '../../i18n';
import { translateIn, useT } from '../../i18n';
import { useDuckState, useSession } from '../../services';
import { useBoardBusy } from '../../services/board';
import { useActionBlocker } from '../../services/facts';
import type { ActionKey, LibraryEntry, LibraryProblem } from './library';
import { ACTION_PARAMS, displayName, entriesOf, LIBRARY_ACTIONS } from './library';
import type { Answers, ModelLabel, ParamsSummary, SlotName } from './logic';
import {
  addable,
  answersOf,
  answersProblem,
  endOf,
  firstFreeSlot,
  listedActionSlots,
  libraryActionOf,
  libraryPick,
  libraryUpdates,
  modelLabel,
  outcomeToShow,
  paramsOf,
  paramsSummary,
  slotName,
  slotRow,
} from './logic';
import type { ModelInfo, ModelParams } from './protocol';
import type { OnnxNet, OnnxProblem } from './onnx';
import { modelFileOf, readOnnx } from './onnx';
import { ACTION_SLOTS, SlotState, WALK_SLOT } from './protocol';
import { modelInfosKey, useModelInfos } from './queries';
import { modelsRule } from './rule';
import type { ModelJob, ModelOutcome } from './store';
import { clearSlot, installFromLibrary, installLibrary, installModelFile, useModels } from './store';
import type { ModelsKey } from './strings';

const useModelsT = () => useT<ModelsKey>('models');
const kb = (n: number) => `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;

function useProblemText() {
  const { t } = useModelsT();
  return (problem: LibraryProblem) => (problem ? t(`modelProblem.${problem}` as ModelsKey) : '');
}

/** 一个位置叫什么：模型库里的动作名，或者文件头里的名字 */
function useNameText() {
  const { t } = useModelsT();
  return (name: SlotName): string =>
    name.kind === 'action' ? t(`action.${name.action}` as MessageKey) : name.kind === 'name' ? name.name : t('models.slot', { n: name.slot });
}

/** 一个模型怎么做，一句话（配音不在模型里，在声音页） */
function useHowText() {
  const { t } = useModelsT();
  return (p: ModelParams): string => {
    const how: ParamsSummary = paramsSummary(p);
    return how.kind === 'timed'
      ? t(how.stood ? 'how.timedStood' : 'how.timed', { s: how.seconds.toFixed(1).replace(/\.0$/, '') })
      : t(`how.${how.kind}` as ModelsKey);
  };
}

/** 装一个文件或模型库里的一个（或者一串）、删一个位置，完了让板上各个位置的缓存重读（用户切到别的页也照样做完） */
function useInstall() {
  const link = useSession();
  const client = useQueryClient();
  const reread = () => client.invalidateQueries({ queryKey: modelInfosKey(link.sessionId) });
  const run = async (install: (l: { session: NonNullable<typeof link.session>; sessionId: number }) => Promise<void>) => {
    if (!link.session) {
      return;
    }
    await install({ session: link.session, sessionId: link.sessionId });
    await reread();
  };
  return {
    file: (bytes: Uint8Array, slot: number, title: string) => run((l) => installModelFile(l, bytes, slot, title)),
    library: (entry: LibraryEntry, slot: number) => run((l) => installFromLibrary(l, entry, slot, displayName(entry))),
    // 一个接一个装：装好一个就重读，那一行马上是新的
    all: (items: { entry: LibraryEntry; slot: number }[]) =>
      run((l) => installLibrary(l, items.map((item) => ({ ...item, title: displayName(item.entry) })), reread)),
    clear: (slot: number, title: string) => run((l) => clearSlot(l, slot, title)),
  };
}

/** "现在的模型"那一格的文字 */
function useLabelText() {
  const { t, tc } = useModelsT();
  return (label: ModelLabel): string => {
    switch (label.kind) {
      case 'loading':
        return t('loading');
      case 'unknown':
        return '—';
      case 'library':
        return displayName(label.entry);
      case 'stale':
        return t('models.stale', { name: displayName(label.entry) });
      case 'modified':
        return t('models.modified', { name: displayName(label.entry) });
      case 'named':
        return label.name;
      case 'unnamed':
        return t('models.unnamed');
      case 'slot':
        return tc('slotState', label.slotState, 'slotState.unknown');
    }
  };
}

/**
 * 一个位置用哪个模型：一个下拉框（这个动作在模型库里的所有模型，最新的在最前）加一个安装按钮，装进这个位置。
 * 下拉框也是"现在用的模型"：没挑过时选着板上装着的，板上的不在模型库里就显示它的名字（libraryPick）。
 * 后面跟着的按钮（删除，或者空出删除那么宽）由那一行给（children），和安装按钮放在一组，靠右对齐。
 */
function LibraryPicker({
  slot,
  entries,
  label,
  name,
  disabled,
  children,
}: {
  slot: number;
  entries: readonly LibraryEntry[];
  label: ModelLabel;
  name: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const { t } = useModelsT();
  const install = useInstall();
  const downloading = useModels((s) => s.downloading);
  const labelText = useLabelText();
  // 用户在下拉框里挑的；null 是没挑过
  const [picked, setPicked] = useState<string | null>(null);
  const pick = libraryPick(entries, label, picked);
  if (!pick) {
    const text = labelText(label);
    return (
      <>
        <span className="model-choice model-name sub" title={text}>
          {text}
        </span>
        <span className="model-buttons">{children}</span>
      </>
    );
  }
  const { chosen } = pick;
  return (
    <>
      <select
        className="input model-choice"
        value={chosen?.id ?? ''}
        disabled={disabled || downloading !== null}
        aria-label={`${t('models.colModel')} ${name}`}
        onChange={(e) => setPicked(e.target.value)}
      >
        {!chosen && (
          <option value="" disabled>
            {labelText(label)}
          </option>
        )}
        {entries.map((entry, i) => (
          <option key={entry.id} value={entry.id}>
            {displayName(entry)}
            {i === 0 && entries.length > 1 ? t('models.latest') : ''}
          </option>
        ))}
      </select>
      <span className="model-buttons">
        {pick.newer && <span className="tag new">{t('models.newer')}</span>}
        <button
          className={`btn ${pick.installed ? 'btn-quiet' : 'btn-glass'}`}
          disabled={disabled || pick.installed || downloading !== null}
          aria-label={`${t(pick.installed ? 'models.installed' : 'models.install')} ${name}`}
          onClick={() => chosen && void install.library(chosen, slot)}
        >
          {pick.installed ? t('models.installed') : t('models.install')}
        </button>
        {children}
      </span>
    </>
  );
}

/** 没有删除按钮的行（走路、添加动作）：空出删除按钮那么宽，各行的安装按钮才对得齐 */
function RemoveGap() {
  const { t } = useModelsT();
  return (
    <span className="btn btn-quiet model-gap" aria-hidden="true">
      {t('models.remove')}
    </span>
  );
}

/** 正在装（或者正在下载）的进度：在那一行里代替下拉框，从文件装时也在文件那张卡片上 */
function JobProgress({ title, job }: { title: string; job: ModelJob | null }) {
  const { t } = useModelsT();
  const pct = !job ? 0 : job.phase === 'write' ? (100 * job.done) / job.total : job.phase === 'commit' ? 100 : 0;
  const detail = !job
    ? t('models.downloading')
    : job.phase === 'write'
      ? t('models.writing', { done: kb(job.done), total: kb(job.total) })
      : t(job.phase === 'erase' ? 'models.erase' : 'models.commit');
  return (
    <div className="model-progress" role="status">
      <div className="progress">
        <i style={{ width: `${pct}%` }} />
      </div>
      <span className="sub">
        {title} · {detail}
      </span>
    </div>
  );
}

/** 装失败的那句话 */
function useFailureText() {
  const { t, why } = useModelsT();
  return (outcome: Extract<ModelOutcome, { ok: false }>) =>
    t(`modelError.${outcome.code}` as ModelsKey, { reason: outcome.reason ? why(outcome.reason) : outcome.detail, offset: outcome.offset ?? 0 });
}

/**
 * 一行底下出的问题：从模型库下载不到、文件不对，或者装失败、删失败（"安装 / 更新"时停在哪一行就写在哪一行）；
 * 都没有、走路模型的位置空着时（noWalk），说一句机器鸭站不起来
 */
function RowNote({ slot, entries, noWalk = false }: { slot: number; entries: readonly LibraryEntry[]; noWalk?: boolean }) {
  const { t } = useModelsT();
  const { sessionId } = useSession();
  const problemText = useProblemText();
  const failureText = useFailureText();
  const libraryProblem = useModels((s) => (s.libraryProblem?.sessionId === sessionId ? s.libraryProblem : null));
  const job = useModels((s) => s.job);
  const outcome = outcomeToShow(useModels((s) => s.outcome), sessionId);
  if (libraryProblem && !job && entries.some((entry) => entry.id === libraryProblem.id)) {
    return (
      <p className="bad-text row-note" role="alert">
        {libraryProblem.problem === 'download'
          ? t('models.downloadFailed', { error: libraryProblem.detail ?? '' })
          : problemText(libraryProblem.problem)}
      </p>
    );
  }
  if (outcome && !outcome.ok && outcome.slot === slot) {
    return (
      <p className="bad-text row-note" role="alert">
        {failureText(outcome)}
      </p>
    );
  }
  if (noWalk) {
    return <p className="warn-text row-note">{t('models.noWalk')}</p>;
  }
  return null;
}

interface RowProps {
  slot: number;
  info: ModelInfo | undefined;
  reading: boolean;
  disabled: boolean;
}

/** 一个位置一行：叫什么、怎么做、状态、自检误差、用哪个模型（正在装就是进度）、删除 */
function SlotRowView({ slot, info, reading, disabled }: RowProps) {
  const { t, tc } = useModelsT();
  const status = useDuckState((s) => s.status);
  const job = useModels((s) => s.job);
  const downloading = useModels((s) => (s.downloadingSlot === slot ? s.downloading : null));
  const queue = useModels((s) => s.queue);
  const clearing = useModels((s) => s.clearing);
  const labelText = useLabelText();
  const nameText = useNameText();
  const howText = useHowText();
  const answerLines = useAnswerLines();
  const install = useInstall();
  // 展开看这个模型怎么跑（五个问题的答案）
  const [open, setOpen] = useState(false);
  const row = slotRow(slot, status, info);
  const label = modelLabel(info, reading);
  const walk = slot === WALK_SLOT;
  const action = walk ? 'walk' : libraryActionOf(info);
  const entries = action ? entriesOf(action) : [];
  const named = slotName(info, slot);
  const name = walk ? t('action.walk' as MessageKey) : nameText(named);
  const has = info?.slot_state === SlotState.HAS_MODEL;
  // 位置里有东西（文件坏了的也算）就能删，走路也一样：删了以后站不起来（停止原因 10），这一行就能装回来
  const removable = info !== undefined && info.slot_state !== SlotState.EMPTY;
  // 位置坏了、正忙、读不了：有下拉框的（走路那一行）在状态旁边说一句；没有下拉框的，模型那一格就是这句话
  const slotNote = label.kind === 'slot' && label.slotState !== SlotState.EMPTY && entries.length > 0 ? labelText(label) : null;
  // 这一行正在装：先下载（从模型库装时），再擦、写、校验
  const rowJob = job?.slot === slot ? job : null;
  const fetching = downloading !== null ? (entries.find((entry) => entry.id === downloading) ?? null) : null;
  const busy = rowJob !== null || downloading !== null || clearing === slot;
  const noWalk = walk && info?.slot_state === SlotState.EMPTY && !busy && !queue.includes(slot);
  return (
    <>
    <tr>
      <td>
        <span className="model-slot-name" title={name}>
          {name}
        </span>
        {!walk && named.kind !== 'slot' && <span className="sub"> · {t('models.slot', { n: slot })}</span>}
      </td>
      <td className="sub">
        {has && info ? (
          <>
            {howText(info)}{' '}
            <button type="button" className="link-toggle" aria-expanded={open} aria-label={`${t(open ? 'models.hideDetails' : 'models.details')} ${name}`} onClick={() => setOpen(!open)}>
              {t(open ? 'models.hideDetails' : 'models.details')}
            </button>
          </>
        ) : (
          '—'
        )}
      </td>
      <td>
        {busy ? (
          <span className="tag warn">{t(clearing === slot ? 'models.removing' : 'models.installingTag')}</span>
        ) : queue.includes(slot) ? (
          <span className="tag">{t('models.queued')}</span>
        ) : (
          <span className={`tag ${row.state === 1 ? 'ok' : 'warn'}`}>{tc('model', row.state ?? 0, 'state.unknown')}</span>
        )}
        {slotNote && <span className="sub warn-text"> {slotNote}</span>}
      </td>
      <td className="num sub">{row.selftestError !== null ? row.selftestError.toExponential(1) : '—'}</td>
      <td className="grow">
        {rowJob || downloading ? (
          <JobProgress title={rowJob?.title ?? (fetching ? displayName(fetching) : '')} job={rowJob} />
        ) : (
          <div className="field-row model-row-actions">
            <LibraryPicker slot={slot} entries={entries} label={label} name={name} disabled={disabled || busy}>
              {removable ? (
                <button className="btn btn-danger" disabled={disabled || busy} aria-label={`${t('models.remove')} ${name}`} onClick={() => void install.clear(slot, name)}>
                  {t('models.remove')}
                </button>
              ) : (
                <RemoveGap />
              )}
            </LibraryPicker>
          </div>
        )}
        <RowNote slot={slot} entries={entries} noWalk={noWalk} />
      </td>
    </tr>
    {open && has && info && (
      <tr className="model-answers-row">
        <td colSpan={5}>
          <ul className="model-answers">
            {answerLines(info).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </td>
      </tr>
    )}
    </>
  );
}

/** 最后一行：从模型库挑一个板上还没有的动作，装进第一个空位置 */
function AddRow({ infos, disabled }: { infos: Partial<Record<number, ModelInfo>>; disabled: boolean }) {
  const { t } = useModelsT();
  const install = useInstall();
  const job = useModels((s) => s.job);
  const downloading = useModels((s) => s.downloading);
  const downloadingSlot = useModels((s) => s.downloadingSlot);
  const [picked, setPicked] = useState<string>('');
  const choices = addable(infos);
  const slot = firstFreeSlot(infos);
  // 正在装进一个表里还没有的位置（空着的）：先下载，再擦、写、校验
  const listed = listedActionSlots(infos);
  const isNew = (s: number | null | undefined) => s !== null && s !== undefined && s !== WALK_SLOT && !listed.includes(s);
  const newJob = job && isNew(job.slot) ? job : null;
  const newFetch = !newJob && isNew(downloadingSlot) ? choices.find((entry) => entry.id === downloading) : undefined;
  const chosen = choices.find((entry) => entry.id === picked) ?? choices[0];
  if (!newJob && !newFetch && choices.length === 0) {
    return null;
  }
  return (
    <tr>
      <td>{t('models.add')}</td>
      <td className="sub">—</td>
      <td />
      <td />
      <td className="grow">
        {newJob || newFetch ? (
          <JobProgress title={newJob?.title ?? (newFetch ? displayName(newFetch) : '')} job={newJob} />
        ) : slot === null ? (
          <span className="sub warn-text">{t('models.full')}</span>
        ) : (
          <div className="field-row model-row-actions">
            <select className="input model-choice" value={chosen?.id ?? ''} disabled={disabled || downloading !== null} aria-label={t('models.add')} onChange={(e) => setPicked(e.target.value)}>
              {choices.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {t(`action.${entry.action}` as MessageKey)} · {displayName(entry)}
                  {entriesOf(entry.action)[0] === entry && entriesOf(entry.action).length > 1 ? t('models.latest') : ''}
                </option>
              ))}
            </select>
            <span className="model-buttons">
              <button className="btn btn-glass" disabled={disabled || !chosen || downloading !== null} onClick={() => chosen && void install.library(chosen, slot)}>
                {t('models.install')}
              </button>
              <RemoveGap />
            </span>
          </div>
        )}
        {slot !== null && <RowNote slot={slot} entries={choices} />}
      </td>
    </tr>
  );
}

/** 板上的模型：走路一行，装着的动作一个一行，最后是添加动作 */
function ActionsCard({ disabled }: { disabled: boolean }) {
  const { t } = useModelsT();
  const slots = useModelInfos();
  const infos = slots.data?.infos ?? {};
  const reading = slots.isFetching;
  const readFailed = slots.data?.failed ?? false;
  const job = useModels((s) => s.job);
  const downloading = useModels((s) => s.downloading);
  const install = useInstall();
  const updates = libraryUpdates(infos);
  return (
    <section className="liquid glass-card card">
      <div className="card-head">
        <div>
          <h2>{t('models.title')}</h2>
          <p className="lead">{t('models.lead')}</p>
          <p className="lead em">{t('models.growing')}</p>
        </div>
        <div className="field-row">
          {updates.length > 0 && (
            <button className="btn btn-primary" disabled={disabled || downloading !== null} title={t('models.installAllNote')} onClick={() => void install.all(updates)}>
              {t('models.installAll', { n: updates.length })}
            </button>
          )}
          <button className="btn btn-quiet" disabled={reading || !!job} onClick={() => void slots.refetch()}>
            {reading ? t('loading') : t('models.refresh')}
          </button>
        </div>
      </div>
      {readFailed && <p className="sub warn-text">{t('models.readFailed')}</p>}
      <div className="table-wrap">
        <table className="models-table">
          <thead>
            <tr>
              <th>{t('models.colAction')}</th>
              <th>{t('models.colHow')}</th>
              <th>{t('models.colState')}</th>
              <th className="num">{t('models.colSelftest')}</th>
              <th className="grow">{t('models.colModel')}</th>
            </tr>
          </thead>
          <tbody>
            {[WALK_SLOT, ...listedActionSlots(infos)].map((slot) => (
              <SlotRowView key={slot} slot={slot} info={infos[slot]} reading={reading} disabled={disabled} />
            ))}
            {slots.data && <AddRow infos={infos} disabled={disabled} />}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 选的 ONNX：自己训练的网络，网页上转成模型文件再装（和 duck-onboard export_model.py 转出来的逐字节相同） */
interface ChosenOnnx {
  name: string;
  bytes: Uint8Array;
  net: OnnxNet | null;
  problem: OnnxProblem | null;
}

/** 文件名像哪个动作（walk_…、pick_…、excited_…、shy_…、giggle_…、sassy_…、proud_…、hmph_…、tremendous…）就先照它填；认不出照表情动作（一次性的动作，最常见） */
function templateFor(fileName: string): ActionKey {
  const stem = fileName.toLowerCase();
  const prefix: [string, ActionKey][] = [['walk', 'walk'], ['pick', 'pick'], ['roll', 'roll'], ['getup', 'getup'], ['sit', 'sit'], ['excited', 'expressive'], ['shy', 'shy'], ['giggle', 'giggle'], ['sassy', 'sassy'], ['proud', 'proud'], ['hmph', 'hmph'], ['tremendous', 'dance']];
  return prefix.find(([p]) => stem.startsWith(p))?.[1] ?? 'expressive';
}
const stemOf = (fileName: string) => fileName.replace(/\.[^.]*$/, '');
/** 秒数、平滑给人看：最多两位小数，不带多余的 0 */
const num = (n: number) => String(Number(n.toFixed(2)));

/** 一组按钮选一个（.seg）；不能搭配的灰着 */
function Choice<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; text: string; off?: boolean }[];
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={value === o.value} disabled={disabled || o.off} onClick={() => onChange(o.value)}>
          {o.text}
        </button>
      ))}
    </div>
  );
}

/** 填一个数（秒、度、平滑）；前面紧挨着说明它的勾选框时不再写一遍名字（quiet） */
function NumberField({ label, value, min, max, step, disabled, quiet = false, onChange }: { label: string; value: number; min: number; max?: number; step: number; disabled: boolean; quiet?: boolean; onChange: (value: number) => void }) {
  return (
    <label className="inline own-number">
      {!quiet && <span className="sub">{label}</span>}
      <input className="input narrow" type="number" min={min} max={max} step={step} value={value} disabled={disabled} aria-label={label} onChange={(e) => onChange(Number(e.target.value) || 0)} />
    </label>
  );
}

/**
 * 一个动作怎么跑：五个问题（logic.ts 的 Answers）。每一项都摆出来，没有藏起来的值；改一项不动别的。
 * 不能搭配的直接灰着：摔倒了自己做的不能"开关开着一直做"，"开关开着一直做"只能站稳了才算完。走路只问歪了怎么办。
 * 张嘴只有少数动作用（模型库里只有啄地），和平滑一起在"高级"里（OwnCard）。
 */
function Questions({ answers: a, disabled, onChange }: { answers: Answers; disabled: boolean; onChange: (a: Answers) => void }) {
  const { t } = useModelsT();
  const up = (patch: Partial<Answers>) => onChange({ ...a, ...patch });
  const end = endOf(a);
  // 从站着开始、站稳了就算完的（手动做的，不是开关开着一直做的）：不做够几秒，一开始就算站稳了
  const startsStanding = a.start === 'hand' && a.cue !== 'hold';
  const tilt = (
    <>
      <dt>{t('q.tilt')}</dt>
      <dd className="own-q">
        <Choice
          label={t('q.tilt')}
          value={a.tilt}
          disabled={disabled}
          onChange={(tilt) => up({ tilt })}
          options={[
            { value: 'none', text: t('tilt.none') },
            { value: 'limp', text: t('tilt.limp') },
            { value: 'limpOrGetUp', text: t('tilt.limpOrGetUp') },
          ]}
        />
        {a.tilt !== 'none' && <NumberField label={t('tilt.deg')} value={a.tiltDeg} min={1} max={89} step={1} disabled={disabled} onChange={(tiltDeg) => up({ tiltDeg })} />}
      </dd>
    </>
  );
  if (a.walk) {
    return tilt;
  }
  return (
    <>
      <dt>{t('q.start')}</dt>
      <dd className="own-q">
        <Choice
          label={t('q.start')}
          value={a.start}
          disabled={disabled}
          onChange={(start) => up({ start, cue: start === 'fall' && a.cue === 'hold' ? 'none' : a.cue })}
          options={[
            { value: 'hand', text: t('start.hand') },
            { value: 'fall', text: t('start.fall') },
          ]}
        />
      </dd>
      <dt>{t('q.cue')}</dt>
      <dd className="own-q">
        <Choice
          label={t('q.cue')}
          value={a.cue}
          disabled={disabled}
          onChange={(cue) => up({ cue })}
          options={[
            { value: 'none', text: t('cue.none') },
            { value: 'clock', text: t('cue.clock') },
            { value: 'hold', text: t('cue.hold'), off: a.start === 'fall' },
          ]}
        />
        {a.cue === 'clock' && <NumberField label={t('cue.clockSeconds')} value={a.clockSeconds} min={1} step={0.1} disabled={disabled} onChange={(clockSeconds) => up({ clockSeconds })} />}
      </dd>
      <dt>{t('q.end')}</dt>
      <dd className="own-q">
        <Choice
          label={t('q.end')}
          value={end}
          disabled={disabled}
          onChange={(end) => up({ end, minSeconds: end === 'stood' && startsStanding && a.minSeconds === 0 ? 1 : a.minSeconds })}
          options={[
            { value: 'time', text: t('end.time'), off: a.cue === 'hold' },
            { value: 'stood', text: t('end.stood') },
          ]}
        />
        {end === 'time' ? (
          <NumberField label={t('end.seconds')} value={a.seconds} min={0.1} step={0.1} disabled={disabled} onChange={(seconds) => up({ seconds })} />
        ) : (
          <>
            {a.cue === 'hold' && <span className="sub">{t('end.holdNote')}</span>}
            <NumberField label={t('end.min')} value={a.minSeconds} min={0} step={0.1} disabled={disabled} onChange={(minSeconds) => up({ minSeconds })} />
            {startsStanding && <span className={`sub${a.minSeconds > 0 ? '' : ' warn-text'}`}>{t('end.minHint')}</span>}
            <label className="check">
              <input type="checkbox" checked={a.maxSeconds !== null} disabled={disabled} onChange={(e) => up({ maxSeconds: e.target.checked ? a.seconds : null })} />
              {t('end.max')}
            </label>
            {a.maxSeconds !== null && <NumberField label={t('end.max')} quiet value={a.maxSeconds} min={0.1} step={0.1} disabled={disabled} onChange={(maxSeconds) => up({ maxSeconds })} />}
            <label className="check">
              <input type="checkbox" checked={a.knees} disabled={disabled} onChange={(e) => up({ knees: e.target.checked })} />
              {t('end.knees')}
            </label>
          </>
        )}
      </dd>
      {tilt}
    </>
  );
}

/** 板上一个模型怎么跑，一句一句说（五个问题的答案，和装的时候填的一一对得上） */
function useAnswerLines() {
  const { t } = useModelsT();
  return (p: ModelParams): string[] => {
    const a = answersOf(p);
    const tilt = t(`say.tilt.${a.tilt}` as ModelsKey, { d: a.tiltDeg });
    const smooth = t('say.smooth', { leg: num(a.legAlpha), head: num(a.headAlpha) });
    if (a.walk) {
      return [t('say.walk'), tilt, smooth];
    }
    const end =
      endOf(a) === 'time'
        ? t('say.end.time', { s: num(a.seconds) })
        : [
            t(a.cue === 'hold' ? 'say.end.hold' : 'say.end.stood'),
            a.minSeconds > 0 ? t('say.end.min', { s: num(a.minSeconds) }) : null,
            a.maxSeconds !== null ? t('say.end.max', { s: num(a.maxSeconds) }) : null,
            a.knees ? t('say.end.knees') : null,
          ]
            .filter((x) => x !== null)
            .join(t('say.join'));
    return [
      t(`say.start.${a.start}` as ModelsKey),
      a.cue === 'clock' ? t('say.cue.clock', { s: num(a.clockSeconds) }) : t(`say.cue.${a.cue}` as ModelsKey),
      end,
      a.mouthSeconds > 0 ? t('say.mouth', { s: num(a.mouthSeconds) }) : null,
      tilt,
      smooth,
    ].filter((line) => line !== null);
  };
}

/**
 * 自己训练的动作：选一个 ONNX，回答五个问题，装上试试；不满意改一项再装一次（页面记着网络和答案，不用重新选文件）。
 * 普通用户用不到，整张卡片默认收着。
 */
function OwnCard({ disabled }: { disabled: boolean }) {
  const { t } = useModelsT();
  const install = useInstall();
  const job = useModels((s) => s.job);
  const slotsData = useModelInfos().data;
  const infos = slotsData?.infos ?? {};
  const nameText = useNameText();
  const [file, setFile] = useState<ChosenOnnx | null>(null);
  // 用户在"装到"里挑的位置；null 是没挑过
  const [picked, setPicked] = useState<number | null>(null);
  // "先照哪个动作填"选着的
  const [template, setTemplate] = useState<ActionKey>('expressive');
  const [answers, setAnswers] = useState<Answers>(answersOf(ACTION_PARAMS.expressive));
  const [converting, setConverting] = useState(false);
  // 这个文件装好过的位置：按钮变成"再装一次"
  const [installedAt, setInstalledAt] = useState<number | null>(null);
  const walk = answers.walk;
  // 走路只能装到位置 0；动作能装进哪一格都行，没挑过时是第一个空位置（文件坏了的也算），都占着是位置 1（换掉它）
  const slot = !slotsData ? null : walk ? WALK_SLOT : (picked ?? firstFreeSlot(infos) ?? ACTION_SLOTS[0]!);
  const bad = file?.net ? answersProblem(answers) : null;
  const slotText = (n: number) => {
    const info = infos[n];
    return info?.slot_state === SlotState.HAS_MODEL
      ? t('models.replaceSlot', { n, name: nameText(slotName(info, n)) })
      : info?.slot_state === SlotState.BAD_HEADER || info?.slot_state === SlotState.UNREADABLE
        ? t('models.brokenSlot', { n })
        : t('models.emptySlot', { n });
  };

  const choose = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = '';
    if (!f) {
      return;
    }
    const bytes = new Uint8Array(await f.arrayBuffer());
    const read = readOnnx(bytes);
    const start = templateFor(f.name);
    setPicked(null);
    setInstalledAt(null);
    setTemplate(start === 'walk' ? 'expressive' : start);
    setAnswers(answersOf(ACTION_PARAMS[start]));
    setFile({ name: f.name, bytes, net: read.net, problem: read.problem });
  };

  /** 先照一个现成的动作把五个问题填一遍 */
  const fill = (action: ActionKey) => {
    setTemplate(action);
    setAnswers(answersOf(ACTION_PARAMS[action]));
  };

  /** 转成模型文件再装；名字是"动作 文件名"（模型页按文件名显示） */
  const installChosen = async () => {
    if (!file?.net || slot === null || bad) {
      return;
    }
    setConverting(true);
    try {
      const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(file.bytes)));
      const label = `${walk ? 'walk' : template} ${stemOf(file.name)}`;
      await install.file(modelFileOf(file.net, paramsOf(answers), label, sha), slot, stemOf(file.name));
      const outcome = useModels.getState().outcome;
      setInstalledAt(outcome?.ok && outcome.slot === slot ? slot : null);
    } finally {
      setConverting(false);
    }
  };

  const net = file?.net ?? null;
  return (
    <section className="liquid glass-card card">
      <details className="card-fold">
        <summary>{t('own.title')}</summary>
        <div className="card-head">
          <p className="lead">{t('own.lead')}</p>
          <label className="btn btn-glass file-button">
            {t('models.chooseFile')}
            <input type="file" accept=".onnx" onChange={(e) => void choose(e.currentTarget)} />
          </label>
        </div>
        {file && (
          <>
            <dl className="kv own-form">
              <dt>{t('models.file')}</dt>
              <dd>{file.name}</dd>
              <dt>{t('onnx.network')}</dt>
              <dd className={net ? undefined : 'bad-text'}>
                {net ? [net.mean.length, ...net.layers.map((l) => l.n_out)].join(' → ') : t(`onnxProblem.${file.problem ?? 'notOnnx'}` as ModelsKey)}
              </dd>
              {net && (
                <>
                  <dt>{t('own.kind')}</dt>
                  <dd className="own-q">
                    <Choice
                      label={t('own.kind')}
                      value={walk ? 'walk' : 'action'}
                      disabled={disabled}
                      onChange={(kind) => setAnswers(answersOf(ACTION_PARAMS[kind === 'walk' ? 'walk' : template]))}
                      options={[
                        { value: 'action', text: t('own.kind.action') },
                        { value: 'walk', text: t('own.kind.walk') },
                      ]}
                    />
                  </dd>
                  {!walk && (
                    <>
                      <dt>{t('own.template')}</dt>
                      <dd className="own-q">
                        <select className="input wide" value={template} disabled={disabled} aria-label={t('own.template')} onChange={(e) => fill(e.target.value as ActionKey)}>
                          {LIBRARY_ACTIONS.filter((action) => action !== 'walk').map((action) => (
                            <option key={action} value={action}>
                              {t(`action.${action}` as MessageKey)}
                            </option>
                          ))}
                        </select>
                        <span className="sub">{t('own.templateHint')}</span>
                      </dd>
                    </>
                  )}
                  <Questions answers={answers} disabled={disabled} onChange={setAnswers} />
                  <dt>{t('models.target')}</dt>
                  <dd>
                    {slot === null ? (
                      '—'
                    ) : walk ? (
                      slotText(WALK_SLOT)
                    ) : (
                      <select className="input wide" value={slot} disabled={disabled} aria-label={t('models.target')} onChange={(e) => setPicked(Number(e.target.value))}>
                        {ACTION_SLOTS.map((n) => (
                          <option key={n} value={n}>
                            {slotText(n)}
                          </option>
                        ))}
                      </select>
                    )}
                  </dd>
                  <dt>{t('models.check')}</dt>
                  <dd className={bad ? 'bad-text' : 'ok-text'}>{bad ? t(`answersProblem.${bad}` as ModelsKey) : t('onnx.ok')}</dd>
                </>
              )}
            </dl>
            {net && (
              <details className="card-fold own-advanced">
                <summary>{t(walk ? 'own.advancedWalk' : 'own.advanced')}</summary>
                {!walk && (
                  <div className="own-q">
                    <NumberField label={t('q.mouth')} value={answers.mouthSeconds} min={0} step={0.1} disabled={disabled} onChange={(mouthSeconds) => setAnswers({ ...answers, mouthSeconds })} />
                    <span className="sub">{t('mouth.hint')}</span>
                  </div>
                )}
                <div className="own-q">
                  <NumberField label={t('own.leg')} value={answers.legAlpha} min={0} max={0.99} step={0.05} disabled={disabled} onChange={(legAlpha) => setAnswers({ ...answers, legAlpha })} />
                  <NumberField label={t('own.head')} value={answers.headAlpha} min={0} max={0.99} step={0.05} disabled={disabled} onChange={(headAlpha) => setAnswers({ ...answers, headAlpha })} />
                  <span className="sub">{t('own.smoothHint')}</span>
                </div>
              </details>
            )}
            {net && (
              <button className="btn btn-primary spaced" disabled={disabled || converting || !!bad || slot === null} onClick={() => void installChosen()}>
                {converting ? t('onnx.converting') : t(installedAt !== null && installedAt === slot ? 'own.again' : 'own.install')}
              </button>
            )}
            {slot !== null && job?.slot === slot && <JobProgress title={job.title} job={job} />}
            {slot !== null && !job && <OwnOutcome slot={slot} />}
          </>
        )}
      </details>
    </section>
  );
}

/** 装完：结果写在这张卡片上（人在页面下面，不一定看得到表格里那一行）；装好了提醒第一次试要扶着 */
function OwnOutcome({ slot }: { slot: number }) {
  const { t, tc } = useModelsT();
  const { sessionId } = useSession();
  const failureText = useFailureText();
  const outcome = outcomeToShow(useModels((s) => s.outcome), sessionId);
  if (!outcome || outcome.slot !== slot) {
    return null;
  }
  if (!outcome.ok) {
    return <p className="bad-text row-note">{failureText(outcome)}</p>;
  }
  const ready = outcome.status === 1;
  return (
    <>
      <p className={`row-note ${ready ? 'ok-text' : 'warn-text'}`}>
        {t('models.done', { name: outcome.title, seconds: outcome.seconds.toFixed(1) })}{' '}
        {ready
          ? t('models.readyAfter', { error: (outcome.selftestError ?? 0).toExponential(1) })
          : t('models.notReadyAfter', { state: tc('model', outcome.status ?? 0, 'state.unknown') })}
      </p>
      {ready && <p className="row-note warn-text">{t('own.firstTry')}</p>}
    </>
  );
}

export function ModelsPage() {
  const { t, lang } = useModelsT();
  const blocker = useActionBlocker(modelsRule);
  const installing = useModels((s) => s.job !== null || s.clearing !== null);
  // 别的页正在用板子做长任务（更新固件、设置舵机……）
  const otherJob = useBoardBusy('models');

  const disabled = blocker !== null || installing || otherJob !== null;
  return (
    <div className="grid">
      {blocker && blocker !== 'checking' && <p className="banner warn">{t(`blocker.${blocker}` as MessageKey)}</p>}
      {otherJob && <p className="banner warn">{t('busy.board' as MessageKey, { job: translateIn(otherJob, 'nav', lang) })}</p>}
      <ActionsCard disabled={disabled} />
      <OwnCard disabled={disabled} />
    </div>
  );
}
