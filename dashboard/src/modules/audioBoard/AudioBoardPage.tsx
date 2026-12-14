// 写入音频板：把声音页的那几首写进插在电脑上的音频板（U 盘）。不用连机器鸭：从连接页的入口进时（#/tool/audioBoard）也能用。
// 选的盘、看盘得到的打算是这一页的草稿（useState），离开就不留；正在写、写完的结果在 store.ts，写的时候外壳占住这一页。

import { useEffect, useState } from 'react';
import { useT } from '../../i18n';
import { FOLDER_NAME, fileNameOf, TRACKS } from '../sound';
import type { BoardPlan, WriteProgress } from './flow';
import type { PickedBoard, WriterFailure } from './store';
import { canWriteBoard, clearWriter, pickBoard, startWriting, stopWriting, verifyFactoryPack, useAudioWriter } from './store';
import type { AudioBoardKey } from './strings';

const useBoardT = () => useT<AudioBoardKey>('audioBoard');
type T = ReturnType<typeof useBoardT>['t'];

function duration(seconds: number, lang: string): string {
  const s = Math.max(5, Math.round(seconds / 5) * 5);
  if (s < 60) {
    return lang === 'zh' ? `${s} 秒` : `${s} s`;
  }
  const m = Math.round((s / 60) * 2) / 2;
  return lang === 'zh' ? `${m} 分钟` : `${m} min`;
}

function phaseText(p: WriteProgress, t: T): string {
  switch (p.phase) {
    case 'remove':
      return t('writer.phase.remove', { done: p.done + 1, total: p.total });
    case 'write':
      return p.track === null ? t('writer.phase.writeDone') : t('writer.phase.write', { track: p.track, done: p.done + 1, total: p.total });
    case 'verify':
      return t('writer.phase.verify', { track: p.track ?? '' });
    case 'clean':
      return t('writer.phase.clean');
  }
}

/** 看完盘以后：要删什么、要写几首；或者为什么不写 */
function Plan({ plan, estimate }: { plan: BoardPlan; estimate: number }) {
  const { t, lang } = useBoardT();
  return (
    <div className="writer-plan">
      <p className="sub">{t('writer.picked', { name: plan.dirName })}</p>
      {plan.problem ? (
        <div className="banner warn">
          <div>
            {t(`writer.problem.${plan.problem}` as AudioBoardKey, { name: plan.dirName })}
            {plan.problem === 'unknown' && <p className="mono writer-list">{plan.unknown.join('  ')}</p>}
          </div>
        </div>
      ) : (
        <>
          <p>
            {t('writer.planWrite', { n: TRACKS.length - plan.present.length, time: duration(estimate, lang) })}
            {plan.present.length > 0 && ` ${t('writer.planPresent', { n: plan.present.length })}`}
          </p>
          {plan.remove.length > 0 ? (
            <>
              <p>{t('writer.planRemove', { n: plan.remove.length })}</p>
              <p className="mono writer-list">{plan.remove.join('  ')}</p>
            </>
          ) : (
            <p className="sub">{t('writer.planNothing')}</p>
          )}
        </>
      )}
    </div>
  );
}

function WriteCard() {
  const { t } = useBoardT();
  const { running, result, error: writeError } = useAudioWriter();
  // 草稿：选好、看过的盘，还没开始写；离开这一页就没了
  const [board, setBoard] = useState<PickedBoard | null>(null);
  const [surveying, setSurveying] = useState(false);
  const [pickError, setPickError] = useState<WriterFailure | null>(null);
  // 离开这一页：上次写完的结果、出的错不留（正在写时外壳不让离开）
  useEffect(() => clearWriter, []);
  const supported = canWriteBoard();
  const plan = board?.plan ?? null;
  const progress = running?.progress ?? null;
  const stopping = running?.stopping ?? false;
  const error = pickError ?? writeError;
  const stage = running ? 'running' : result ? 'done' : surveying ? 'surveying' : board ? 'ready' : 'idle';

  const [verification, setVerification] = useState<'idle' | 'checking' | 'ok' | 'failed'>('idle');
  const verify = async () => {
    if (!board) return;
    setVerification('checking');
    try {
      await verifyFactoryPack(board);
      setVerification('ok');
    } catch {
      setVerification('failed');
    }
  };
  const pick = async () => {
    setVerification('idle');
    setPickError(null);
    clearWriter();
    const picked = await pickBoard(() => {
      setBoard(null);
      setSurveying(true);
    });
    setSurveying(false);
    if (!picked) {
      return; // 取消了：原来选的还在
    }
    if ('error' in picked) {
      setBoard(null);
      setPickError(picked.error);
      return;
    }
    setBoard(picked.board);
  };
  const write = async () => {
    if (!board) {
      return;
    }
    setPickError(null);
    // 写完了打算就用完了；停了、写到一半出错，盘上是写了一半的样子，要重新看
    if ((await startWriting(board)) !== 'again') {
      setBoard(null);
    }
  };
  const cancel = () => {
    setBoard(null);
    setPickError(null);
  };

  return (
    <section className="liquid glass-card card">
      <h2>{t('nav')}</h2>
      <p className="lead">{t('writer.lead', { n: TRACKS.length })}</p>
      <ol className="writer-steps">
        <li>{t('writer.step1')}</li>
        <li>{t('writer.step2')}</li>
        <li>{t('writer.step3')}</li>
      </ol>

      {!supported && <p className="banner warn">{t('writer.unsupported')}</p>}

      {error && (
        <p className="banner error" role="alert">
          {t(`writer.error.${error.code}` as AudioBoardKey, { track: error.track ?? '', detail: error.detail })}
          {error.partial && ` ${t('writer.halfDone')}`}
        </p>
      )}

      {stage === 'surveying' && (
        <p className="banner job" role="status">
          <span className="spinner" />
          {t('writer.surveying')}
        </p>
      )}

      {stage === 'ready' && board && <Plan plan={board.plan} estimate={board.estimate} />}

      {stage === 'running' && (
        <div className="banner job" role="status">
          <span className="spinner" />
          <div className="grow">
            {progress ? phaseText(progress, t) : t('writer.surveying')}
            <div className="progress">
              <i style={{ width: `${progress && progress.bytesTotal ? (progress.bytesDone / progress.bytesTotal) * 100 : 0}%` }} />
            </div>
            <span className="sub">{stopping ? t('writer.stopping') : t('writer.keepPlugged')}</span>
          </div>
        </div>
      )}

      {stage === 'done' && result && (
        <>
          <p className="banner ok" role="status">
            {t('writer.done', {
              seconds: Math.round(result.seconds),
              // 是 0 的那几样不说
              parts: (['written', 'skipped', 'removed', 'cleaned'] as const)
                .filter((k) => result[k] > 0)
                .map((k) => t(`writer.done.${k}`, { n: result[k] }))
                .join(t('writer.done.sep')),
            })}
          </p>
          <p className="sub">{t('writer.after', { n: TRACKS.length })}</p>
        </>
      )}

      {stage === 'ready' && verification !== 'idle' && <p role="status">{t(`writer.check.${verification}`, { n: TRACKS.length })}</p>}
      <fieldset className="writer-actions" disabled={verification === 'checking'}>
        {stage === 'ready' && !plan?.problem && <button className="btn btn-glass" onClick={() => void verify()}>{t('writer.verifyPack', { n: TRACKS.length })}</button>}
        {(stage === 'idle' || (stage === 'ready' && plan?.problem)) && (
          <button className="btn btn-primary" disabled={!supported} onClick={() => void pick()}>
            {stage === 'idle' ? t('writer.pick') : t('writer.repick')}
          </button>
        )}
        {stage === 'ready' && plan && !plan.problem && (
          <>
            <button className="btn btn-primary" onClick={() => void write()}>
              {plan.remove.length > 0 ? t('writer.startRemove') : t('writer.start')}
            </button>
            <button className="btn btn-glass" onClick={() => void pick()}>
              {t('writer.repick')}
            </button>
          </>
        )}
        {stage === 'ready' && (
          <button className="btn btn-quiet" onClick={cancel}>
            {t('writer.cancel')}
          </button>
        )}
        {stage === 'running' && (
          <button className="btn btn-glass" disabled={stopping} onClick={stopWriting}>
            {t('writer.stop')}
          </button>
        )}
        {stage === 'done' && (
          <button className="btn btn-glass" onClick={clearWriter}>
            {t('writer.again')}
          </button>
        )}
      </fieldset>
      {stage === 'idle' && supported && <p className="sub">{t('writer.pickHint')}</p>}
    </section>
  );
}

function TracksCard() {
  const { t } = useBoardT();
  return (
    <section className="liquid glass-card card">
      <h2>{t('writer.tracks')}</h2>
      <p className="lead">{t('writer.tracksLead')}</p>
      <dl className="kv">
        {TRACKS.map((track) => (
          <div key={track.track} className="contents">
            <dt className="mono">
              {FOLDER_NAME}/{fileNameOf(track.track)}
            </dt>
            <dd>
              {track.name} · {t('writer.seconds', { n: track.seconds.toFixed(1) })} · {(track.bytes / 1024).toFixed(0)} KB
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function AudioBoardPage() {
  return (
    <div className="grid">
      <WriteCard />
      <TracksCard />
    </div>
  );
}
