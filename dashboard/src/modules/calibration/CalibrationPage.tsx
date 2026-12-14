// 标定：舵机零点和 IMU 安装角。采样、预览、保存都在板子上算，流程在 flow.ts。
// 页面只有引导这一种做法（Guide.tsx）：四步一步一步做，旁边有三维模型。这里放整页共用的提示。

import type { MessageKey } from '../../i18n';
import { translateIn, useT } from '../../i18n';
import { useBoardBusy } from '../../services/board';
import { useActionBlocker } from '../../services/facts';
import { Guide } from './Guide';
import { useCalibration } from './queries';
import { calibrationRule } from './rule';
import type { CalibrationKey } from './strings';

export function CalibrationPage() {
  const { t, lang, noteVars } = useT<CalibrationKey>('calibration');
  const cal = useCalibration();
  const blocker = useActionBlocker(calibrationRule);
  // 别的页正在用板子做长任务（更新固件、装模型……）
  const otherJob = useBoardBusy('calibration');
  const m = cal.message;
  return (
    <div className="grid">
      {blocker && blocker !== 'checking' && <p className="banner warn">{t(`blocker.${blocker}` as MessageKey)}</p>}
      {otherJob && <p className="banner warn">{t('busy.board' as MessageKey, { job: translateIn(otherJob, 'nav', lang) })}</p>}
      {m && (
        <p className={`banner ${m.tone}`} role={m.tone === 'error' ? 'alert' : 'status'}>
          {t(m.key, noteVars(m))}
        </p>
      )}
      <Guide cal={cal} disabled={blocker !== null || otherJob !== null} />
    </div>
  );
}
