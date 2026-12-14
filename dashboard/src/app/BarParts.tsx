// 三处顶栏（连接页、菜单框架、不用连机器鸭的页的简单框架）共用的几样：品牌、切换浅色深色、切换语言。

import { setLang, useT } from '../i18n';
import { MoonIcon, SunIcon } from '../ui/icons';
import { toggleTheme, useTheme } from '../ui/theme';

/** logo 和 "Oxbot Duck"。深色时用浅色字的 logo（public/oxbot-logo-dark.svg） */
export function Brand() {
  const { t } = useT();
  const dark = useTheme() === 'dark';
  return (
    <span className="brand">
      {/* 后面紧跟着写了名字，logo 不用读屏再念一遍 */}
      <img src={`${import.meta.env.BASE_URL}${dark ? 'oxbot-logo-dark.svg' : 'oxbot-logo.svg'}`} alt="" />
      <span>{t('app.brand')}</span>
    </span>
  );
}

/** 现在是浅色显示月亮（点了变深色），深色显示太阳 */
export function ThemeButton({ className = '' }: { className?: string }) {
  const { t } = useT();
  const dark = useTheme() === 'dark';
  const label = t(dark ? 'bar.themeLight' : 'bar.themeDark');
  return (
    <button className={`btn btn-quiet ${className}`} aria-label={label} title={label} onClick={toggleTheme}>
      {dark ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}

export function LangButton({ className = '' }: { className?: string }) {
  const { t, lang } = useT();
  return (
    // 按钮上写的是要切到的那种语言（EN / 中文），读屏按那种语言念
    <button className={`btn btn-quiet ${className}`} aria-label={t('bar.langLabel')} onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>
      <span lang={lang === 'zh' ? 'en' : 'zh'}>{t('bar.lang')}</span>
    </button>
  );
}
