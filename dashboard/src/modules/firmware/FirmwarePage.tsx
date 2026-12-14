// 菜单里的"主控固件更新"：看板上的固件，经连着的机器鸭（USB 或蓝牙）更新到跟网页发布的最新一份。
// 板子没反应、刷到一半断了、要刷自己编的 .bin：连接页入口"用 USB 救回主控"（模块 usbRecovery）。流程在 flow.ts，进度在 store.ts。

import { useQuery } from '@tanstack/react-query';
import type { MessageKey } from '../../i18n';
import { translateIn, useT } from '../../i18n';
import { useDuckState, useServices } from '../../services';
import { useBoardBusy } from '../../services/board';
import { useActionBlocker } from '../../services/facts';
import { ProgressCard } from './FlashCards';
import { FIRMWARE_RELEASES, firmwareReleaseName, releaseOnBoard } from './releases';
import { firmwareRule } from './rule';
import { bluetoothCanFlash, downloadFirmwareRelease, sessionFirmware } from './store';
import type { FirmwareKey } from './strings';

const useFirmwareT = () => useT<FirmwareKey>('firmware');

/**
 * 板上是哪个版本、是不是最新，一个"安装固件"：下载跟网页发布的最新一份、核对 sha256，点一下就装。
 * 板上已经是机器鸭固件，EOPB0 早就是它要的档，不用再问。版本以外的（板子、序列号、模型、主频）在概览上
 */
function UpdateCard({ blocked }: { blocked: string | null }) {
  const { t } = useFirmwareT();
  const services = useServices();
  const ble = useDuckState((s) => s.port === 'ble');
  const viaCompanion = useDuckState((s) => s.port === 'lan' || s.companionKind !== null);
  const online = useDuckState((s) => s.phase === 'online');
  const board = useDuckState((s) => s.info);
  const busy = sessionFirmware.use((s) => s.stage.kind === 'flashing');
  const latest = FIRMWARE_RELEASES[0] ?? null;
  const onBoard = board ? releaseOnBoard(board.firmware, board.commit) : null;
  // 没下载下来算出错：不留在缓存里，下次打开这一页再下载
  const image = useQuery({
    queryKey: ['firmware', 'release', latest?.sha256 ?? 'none'],
    enabled: !!latest,
    queryFn: async () => {
      const got = await downloadFirmwareRelease(latest!);
      if (!got) {
        throw new Error('firmware download failed');
      }
      return got;
    },
    staleTime: Infinity,
    retry: false,
  });
  const ready = !viaCompanion && !!image.data && !image.data.problem && (!ble || bluetoothCanFlash(image.data));
  return (
    <section className="liquid glass-card card">
      <h2>{t('fw.title')}</h2>
      {online && board && (
        <dl className="kv">
          <dt>{t('fw.onBoard')}</dt>
          <dd>{`${board.firmware}${board.commit ? ` (${board.commit.slice(0, 7)})` : ''}`}</dd>
        </dl>
      )}
      {online && onBoard && (
        <p className={`banner ${onBoard.is === 'latest' ? 'ok' : 'warn'} spaced`} role="status">
          {t(`fw.release.${onBoard.is}`, { latest: onBoard.latest ? firmwareReleaseName(onBoard.latest) : '' })}
        </p>
      )}
      {image.isPending && <p className="sub">{t('release.downloading')}</p>}
      {image.isError && <p className="banner error">{t('release.failedLatest')}</p>}
      <div className="field-row actions">
        <button className="btn btn-primary" disabled={!ready || busy || blocked !== null} onClick={() => void sessionFirmware.start(services, image.data ?? null, true)}>
          {busy ? t('fw.installing') : t('fw.install')}
        </button>
        {blocked && <span className="sub">{blocked}</span>}
      </div>
      <p className="sub spaced">{t(viaCompanion ? 'fw.noteCompanion' : ble ? 'fw.noteBle' : 'fw.note')}</p>
    </section>
  );
}

export function FirmwarePage() {
  const { t, lang } = useFirmwareT();
  const online = useDuckState((s) => s.phase === 'online');
  const actionBlocker = useActionBlocker(firmwareRule);
  // 别的页正在用板子做长任务（装模型、设置舵机……）
  const otherJob = useBoardBusy('firmware');
  // 没连着板子时（更新途中）不看板子的状态
  const blocker = online ? actionBlocker : null;
  // 没连着时（刷到一半板子还在 DFU 里）照样能点：没有板子就直接等 DFU 设备，出错提示说的"再点一次'安装固件'"就是这个
  const blocked = otherJob ? t('busy.board' as MessageKey, { job: translateIn(otherJob, 'nav', lang) }) : blocker ? t(`blocker.${blocker}` as MessageKey) : null;
  return (
    <div className="grid">
      <UpdateCard blocked={blocked} />
      <ProgressCard flash={sessionFirmware} />
    </div>
  );
}
