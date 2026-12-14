// 连接页入口的"用 USB 救回主控"：教用户按住 BOOT 插线让主控进 DFU，再选固件刷。选固件、步骤和结果的卡片是固件模块的。
// 离开这一页就清掉上次的结果。

import { useEffect } from 'react';
import type { MessageKey } from '../../i18n';
import { translateIn, useT } from '../../i18n';
import { useBoardBusy } from '../../services/board';
import { FileCard, ProgressCard } from '../firmware';
import { recoveryFlash } from './store';
import type { UsbRecoveryKey } from './strings';

export function RecoveryPage() {
  const { t, lang } = useT<UsbRecoveryKey>('usbRecovery');
  // 别的页正在用板子做长任务
  const otherJob = useBoardBusy('usbRecovery');
  const blocked = otherJob ? t('busy.board' as MessageKey, { job: translateIn(otherJob, 'nav', lang) }) : null;
  useEffect(() => {
    recoveryFlash.dismiss();
    return () => recoveryFlash.dismiss();
  }, []);
  return (
    <div className="grid">
      <section className="liquid glass-card card">
        <h2>{t('how.title')}</h2>
        <ol className="help">
          <li>{t('how.1')}</li>
          <li>{t('how.2')}</li>
          <li>{t('how.3')}</li>
        </ol>
      </section>
      <FileCard flash={recoveryFlash} blocked={blocked} />
      <ProgressCard flash={recoveryFlash} />
    </div>
  );
}
