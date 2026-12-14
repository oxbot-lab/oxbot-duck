// 页面上的版本：连接页底部和菜单最下面各一行，写版本号和提交号（有人反馈问题时对得回是哪个提交编的）。
// 构建时间放在鼠标停上去的提示里。

import { useT } from '../i18n';
import { BUILD, formatBuildTime } from './build';

export function BuildStamp() {
  const { t } = useT();
  const commit = BUILD.dirty ? t('build.dirty', { commit: BUILD.commit }) : BUILD.commit;
  // 开发服务器上代码随时在改，构建时间没有意义
  const when = import.meta.env.DEV ? t('build.dev') : formatBuildTime(BUILD.time);
  return (
    <p className="build-stamp" title={when}>
      {t('build.stamp', { version: BUILD.version, commit })}
    </p>
  );
}
