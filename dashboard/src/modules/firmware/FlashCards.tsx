// 刷机器鸭固件的卡片：步骤和结果（ProgressCard），菜单里的"主控固件更新"和连接页入口的"用 USB 救回主控"（模块 usbRecovery）都用；
// 选固件（FileCard）只有后者用。状态（flash）由页面交进来，卡片自己不留东西。

import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { useDuckState, useServices } from '../../services';
import type { FlashStep } from './flow';
import { FIRMWARE_RELEASES, firmwareReleaseName } from './releases';
import { makeFirmwareImage } from './sim';
import type { FirmwareFlash, FirmwareImage } from './store';
import { bluetoothCanFlash, downloadFirmwareRelease, readImage } from './store';
import type { FirmwareKey } from './strings';

const useFirmwareT = () => useT<FirmwareKey>('firmware');
type FirmwareT = ReturnType<typeof useFirmwareT>['t'];

const kb = (n: number) => `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;

function imageCheckText(image: FirmwareImage, t: FirmwareT): string {
  const p = image.problem;
  if (!p) {
    return t(image.walkAll ? 'fw.imageOk' : 'fw.imageOther');
  }
  return t(`imageProblem.${p.code}` as FirmwareKey, { value: p.value });
}

/**
 * 选固件（最新的一份，或者自己的 .bin）、检查、同意改 EOPB0、安装。连接页入口"用 USB 救回主控"用；
 * flash：那一页的刷写状态。blocked：不能开始的原因
 */
export function FileCard({ flash, blocked }: { flash: FirmwareFlash; blocked: string | null }) {
  const { t } = useFirmwareT();
  const services = useServices();
  const simulated = useDuckState((s) => s.simulated);
  // 选的文件和"同意"的勾是草稿：离开这一页就没了，点"安装固件"时才交给 flash.start
  const [image, setImage] = useState<FirmwareImage | null>(null);
  const [consent, setConsent] = useState(false);
  const busy = flash.use((s) => s.stage.kind === 'flashing');

  // 每选一次加一：下载版本的时候又选了别的，下载完不顶掉
  const picks = useRef(0);
  const [releaseFailed, setReleaseFailed] = useState(false);
  const release = FIRMWARE_RELEASES.find((r) => image?.fileName === firmwareReleaseName(r));

  const take = (next: FirmwareImage) => {
    picks.current += 1;
    setReleaseFailed(false);
    setImage(next);
    setConsent(false);
    // 看完上一次的结果换一个文件再试
    flash.dismiss();
  };
  const takeImage = async (bytes: Uint8Array, fileName: string | null) => take(await readImage(bytes, fileName));
  const choose = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = '';
    if (f) {
      await takeImage(new Uint8Array(await f.arrayBuffer()), f.name);
    }
  };
  const pickRelease = async (file: string) => {
    const r = FIRMWARE_RELEASES.find((x) => x.file === file);
    if (!r) {
      return;
    }
    const pick = (picks.current += 1);
    const next = await downloadFirmwareRelease(r);
    // 下载期间又选了别的、或者开始刷了：不顶掉
    if (pick !== picks.current || flash.use.getState().stage.kind === 'flashing') {
      return;
    }
    if (next) {
      take(next);
    } else {
      setReleaseFailed(true);
    }
  };

  const ble = useDuckState((s) => s.port === 'ble');
  const ready = !!image && !image.problem && (!image.walkAll || consent) && (!ble || bluetoothCanFlash(image));
  const why = blocked ?? (ble && image && !image.problem && !bluetoothCanFlash(image) ? t('fw.bleUsbOnly') : null);
  return (
    <section className="liquid glass-card card">
      <h2>{t('fw.choose')}</h2>
      <p className="lead">{t('fw.chooseLead')}</p>
      {releaseFailed && <p className="banner error">{t('release.failed')}</p>}
      <div className="field-row center">
        <select className="input wide" value={release?.file ?? ''} disabled={busy} onChange={(e) => void pickRelease(e.target.value)}>
          <option value="" disabled>
            {t('release.choose')}
          </option>
          {FIRMWARE_RELEASES.map((r, i) => (
            <option key={r.file} value={r.file}>
              {`${firmwareReleaseName(r)}${i === 0 ? t('release.latest') : ''}`}
            </option>
          ))}
        </select>
        <label className={`btn btn-glass file-button${busy ? ' disabled' : ''}`}>
          {t('fw.chooseFile')}
          <input type="file" accept=".bin,application/octet-stream" disabled={busy} onChange={(e) => void choose(e.currentTarget)} />
        </label>
        {simulated && (
          <button className="btn btn-quiet" disabled={busy} onClick={() => void takeImage(makeFirmwareImage(), null)}>
            {t('fw.useDemo')}
          </button>
        )}
      </div>
      {image && (
        <>
          <dl className="kv spaced">
            <dt>{t('fw.file')}</dt>
            <dd>{image.fileName ?? t('fw.demoImage')}</dd>
            <dt>{t('fw.size')}</dt>
            <dd>
              {image.bytes.length.toLocaleString()} B · {kb(image.bytes.length)}
            </dd>
            <dt>{t('fw.check')}</dt>
            {/* 文件哪里不对（栈顶、复位入口的地址）给开发看，鼠标悬停时显示 */}
            <dd className={image.problem ? 'bad-text' : 'ok-text'} title={image.problem ? `${image.problem.code} ${image.problem.value}` : undefined}>
              {imageCheckText(image, t)}
            </dd>
          </dl>
          {image.walkAll && !image.problem && (
            <label className="consent">
              <input type="checkbox" checked={consent} disabled={busy} onChange={(e) => setConsent(e.target.checked)} />
              <span>{t('fw.consent')}</span>
            </label>
          )}
        </>
      )}
      <div className="field-row actions">
        <button className="btn btn-primary" disabled={!ready || busy || blocked !== null} onClick={() => void flash.start(services, image, consent)}>
          {busy ? t('fw.installing') : t('fw.install')}
        </button>
        {why && <span className="sub">{why}</span>}
      </div>
    </section>
  );
}

interface DfuWaitProps {
  since: number | null;
  needsPick: boolean;
  pickEmpty: boolean;
}

/** 等 DFU 设备时：等了几秒；第一次要授权；等久了或者列表是空的，就教用户手动进 DFU（偶尔重启进不去） */
function DfuWait({ since, needsPick, pickEmpty, onPick }: DfuWaitProps & { onPick: () => void }) {
  const { t } = useFirmwareT();
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(id);
  }, []);
  const seconds = since === null ? 0 : Math.floor((now - since) / 1000);
  // 列表是空的最要紧（板子没进 DFU）；别的等久了再说
  const hint: FirmwareKey | null = pickEmpty ? 'fw.pickEmpty' : seconds >= MANUAL_DFU_AFTER_S ? 'fw.manualDfu' : null;
  return (
    <div className="pick">
      <p className="sub">{t('fw.waitingDfu', { n: seconds })}</p>
      {needsPick && <p className="sub">{t('fw.pickHint')}</p>}
      {hint && <p className="banner warn">{t(hint, { n: seconds })}</p>}
      {needsPick && (
        <button className="btn btn-primary" onClick={onPick}>
          {t('fw.pickDfu')}
        </button>
      )}
    </div>
  );
}

/** 板子重启后多少秒还没看到 DFU 设备，就提示手动进 DFU：正常 1 秒内就出现（真板实测 0.8 秒） */
const MANUAL_DFU_AFTER_S = 10;

type RowState = 'pending' | 'active' | 'done' | 'failed' | 'skipped' | 'warn';

/** 一次流程停在哪：还在跑、成功、成功但最后一步要提醒（新固件没连上）、失败 */
type RunEnd = 'running' | 'ok' | 'warn' | 'failed';

/**
 * 步骤列表每一行的样子。走过的步骤里最靠后的那一行是"现在"：前面的做完了，后面的还没到，它自己按 end。
 * skipped(i, unvisited)：这一行算跳过（unvisited：已经走过去了，它的步骤一个也没走）
 */
function rowStates<S extends string>(
  rows: readonly { steps: readonly S[] }[],
  taken: readonly S[],
  end: RunEnd,
  skipped: (i: number, unvisited: boolean) => boolean,
): RowState[] {
  const current = Math.max(-1, ...taken.map((step) => rows.findIndex((r) => r.steps.includes(step))));
  return rows.map((row, i) => {
    if (skipped(i, i < current && !row.steps.some((s) => taken.includes(s)))) {
      return 'skipped';
    }
    if (i !== current) {
      return i < current ? 'done' : 'pending';
    }
    return end === 'running' ? 'active' : end === 'ok' ? 'done' : end;
  });
}

interface StepRow {
  key: string;
  label: string;
  state: RowState;
  /** 这一行下面的说明、进度、按钮 */
  detail?: ReactNode;
}

/** 步骤列表 */
function StepList({ rows }: { rows: StepRow[] }) {
  return (
    <ol className="flash-steps">
      {rows.map((row) => (
        <li key={row.key} className={row.state}>
          <span className="mark" aria-hidden>
            {row.state === 'active' ? <span className="spinner" /> : row.state === 'done' ? '✓' : row.state === 'failed' || row.state === 'warn' ? '!' : ''}
          </span>
          <div className="grow">
            <div>{row.label}</div>
            {row.detail}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Bar({ done, total, text }: { done: number; total: number; text: string }) {
  return (
    <>
      <div className="progress">
        <i style={{ width: `${(100 * done) / total}%` }} />
      </div>
      <div className="sub">{text}</div>
    </>
  );
}

// ---------- 更新固件 ----------

const ROWS = [
  { key: 'restart', steps: ['restart'] },
  { key: 'dfu', steps: ['findDfu', 'pickDfu'] },
  { key: 'erase', steps: ['erase'] },
  { key: 'write', steps: ['write'] },
  { key: 'verify', steps: ['verify'] },
  { key: 'start', steps: ['start'] },
] as const satisfies readonly { key: string; steps: readonly FlashStep[] }[];

/** 经蓝牙：没有 DFU 设备那一步，擦除和校验报的是百分比 */
const BLE_ROWS = [
  { key: 'restart', steps: ['restart'] },
  { key: 'erase', steps: ['erase'] },
  { key: 'write', steps: ['write'] },
  { key: 'verify', steps: ['verify'] },
  { key: 'start', steps: ['start'] },
] as const satisfies readonly { key: string; steps: readonly FlashStep[] }[];

/** 失败的细节（核对不上的地址、蓝牙芯片的结果码），给开发看，鼠标悬停时显示 */
const failureDetail = (o: { address: number | null; result: number | null }): string | undefined =>
  [o.address !== null ? `0x${o.address.toString(16)}` : null, o.result !== null ? `result ${o.result}` : null].filter(Boolean).join(' · ') || undefined;

/** 刷写的步骤、进度和结果；只有正在刷和刷完显示。flash：这一页的刷写状态 */
export function ProgressCard({ flash }: { flash: FirmwareFlash }) {
  const { t, tc, why } = useFirmwareT();
  const stage = flash.use((s) => s.stage);
  const services = useServices();
  const online = useDuckState((s) => s.phase === 'online');
  const liveStatus = useDuckState((s) => s.status);
  const boardInfo = useDuckState((s) => s.info);
  // 只有正在刷和刷完要显示步骤
  if (stage.kind !== 'flashing' && stage.kind !== 'done') {
    return null;
  }
  const outcome = stage.kind === 'done' ? stage.outcome : null;
  // 刷的是机器鸭固件、它没连上：最后一步提醒拔插 USB。别的固件认不出来不算没成
  const end: RunEnd = !outcome ? 'running' : !outcome.ok ? 'failed' : stage.walkAll && !outcome.status ? 'warn' : 'ok';
  const ble = stage.via === 'ble';
  const table: readonly { key: string; steps: readonly FlashStep[] }[] = ble ? BLE_ROWS : ROWS;
  const states = rowStates(table, stage.steps, end, (i) => i === 0 && stage.skippedRestart);
  const p = stage.kind === 'flashing' ? stage.progress : null;
  const progressText = (phase: 'erase' | 'write' | 'verify') => {
    if (!p || p.phase !== phase) {
      return null;
    }
    if (ble && phase !== 'write') {
      return t(phase === 'erase' ? 'fw.erasingPct' : 'fw.verifyingPct', { n: p.done });
    }
    return phase === 'erase'
      ? t('fw.erasing', { done: p.done, total: p.total })
      : t(phase === 'write' ? 'fw.writingBytes' : 'fw.verifying', { done: kb(p.done), total: kb(p.total) });
  };
  const startLabel: FirmwareKey = stage.walkAll ? 'fw.step.start' : 'fw.step.startOther';

  const rows = table.map((row, i): StepRow => {
    const state = states[i]!;
    const phase = row.key === 'erase' || row.key === 'write' || row.key === 'verify' ? row.key : null;
    const text = phase && state === 'active' ? progressText(phase) : null;
    return {
      key: row.key,
      label: t(row.key === 'start' ? startLabel : (`fw.step.${row.key}` as FirmwareKey)),
      state,
      detail: (
        <>
          {state === 'skipped' && <div className="sub">{t('fw.skipped')}</div>}
          {row.key === 'dfu' && state === 'active' && stage.kind === 'flashing' && (
            <DfuWait since={stage.dfuWaitSince} needsPick={stage.needsPick} pickEmpty={stage.pickEmpty} onPick={() => void flash.pickDfu()} />
          )}
          {text && p && <Bar done={p.done} total={p.total} text={text} />}
          {row.key === 'start' && state === 'active' && <div className="sub">{t(ble ? 'fw.waitingBle' : 'fw.waiting')}</div>}
          {/* 第一次用这块板子时 Chrome 还没被允许用它的串口：要用户点一下、选 Oxbot Duck，页面才能连上新固件。
              蓝牙上更新时板上蓝牙芯片一直连着，用不着 USB */}
          {row.key === 'start' && stage.walkAll && !stage.demo && !ble && !online && (state === 'active' || state === 'warn') && (
            <div className="pick">
              <p className="sub">{t('fw.grantHint')}</p>
              <button className="btn btn-primary" onClick={() => void services.connectUsb()}>
                {t('connect.usb.action')}
              </button>
            </div>
          )}
        </>
      ),
    };
  });

  // 等超时以后用户才连上：用现在读到的状态
  const status = outcome?.ok ? (outcome.status ?? (online && stage.walkAll ? liveStatus : null)) : null;
  // 新固件报的版本（INFO）；还没重新连上时写"—"
  const newVersion = boardInfo ? `${boardInfo.firmware}${boardInfo.commit ? ` (${boardInfo.commit.slice(0, 7)})` : ''}` : '—';
  return (
    <section className="liquid glass-card card">
      <h2>{t('fw.progress')}</h2>
      <StepList rows={rows} />
      {outcome && (
        <div className="spaced">
          {outcome.ok ? (
            <>
              {status ? (
                <p className={`banner ${status.ready ? 'ok' : 'error'}`} role="status">
                  {t(status.ready ? 'fw.done' : 'fw.doneBad', {
                    version: newVersion,
                    seconds: outcome.seconds.toFixed(0),
                  })}
                </p>
              ) : !stage.walkAll ? (
                <p className="banner ok" role="status">
                  {t('fw.doneOther', { seconds: outcome.seconds.toFixed(0) })}
                </p>
              ) : (
                <p className="banner warn" role="status">
                  {t(ble ? 'fw.notBackBle' : 'fw.notBack')}
                </p>
              )}
              {!outcome.verified && <p className="banner warn">{t('fw.notVerified')}</p>}
            </>
          ) : (
            <p className="banner error" role="alert" title={failureDetail(outcome)}>
              {t(`flashError.${outcome.code}` as FirmwareKey, {
                error: outcome.detail,
                reason: outcome.result === null ? t('ispResult.none') : tc('ispResult', outcome.result, 'ispResult.unknown'),
                why: outcome.why ? why(outcome.why) : '',
              })}
            </p>
          )}
          <button className="btn btn-quiet" onClick={flash.dismiss}>
            {t('dismiss')}
          </button>
        </div>
      )}
    </section>
  );
}

