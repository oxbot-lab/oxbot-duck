// 多语言：i18next + react-i18next。
//
// - 公共词条在 zh.ts / en.ts（命名空间 common），en 的类型保证和 zh 的键一模一样；
// - 每个功能模块带自己的词条（命名空间 = 模块 id，见 src/modules/types.ts），模块里找不到的键回退到 common；
// - 占位符沿用 {name}（不是 i18next 默认的 {{name}}），键里有点号，所以关掉 i18next 的嵌套键和命名空间分隔符；
// - 语言：网址里的 ?lang= 优先，其次上次的选择，再其次浏览器的语言。
//
// 页面照旧用 useT()：t 的键有类型检查，模块用 useT(strings) 还能用自己的键。

import i18next from 'i18next';
import { initReactI18next, useTranslation } from 'react-i18next';
import { en } from './en';
import type { MessageKey } from './zh';
import { zh } from './zh';

export type Lang = 'zh' | 'en';
export type { MessageKey };
export type Vars = Record<string, string | number>;

/** protocol/errors.ts 的 Failure（i18n 不引用 protocol，按形状写一份） */
export type FailureWords = { reason: { status: number; why: number } } | { lost: 'timeout' | 'closed' } | { detail: string };
/** 只用公共词条的 t，给要把 t 传来传去的函数用 */
export type Translate = (key: MessageKey, vars?: Vars) => string;

const STORAGE_KEY = 'oxduck-configurator.lang';
const COMMON = 'common';

function initialLang(): Lang {
  const fromUrl = new URLSearchParams(globalThis.location?.search ?? '').get('lang');
  if (fromUrl === 'zh' || fromUrl === 'en') {
    return fromUrl;
  }
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') {
      return saved;
    }
  } catch {
    /* 隐私模式等情况下读不了 */
  }
  return (globalThis.navigator?.language ?? 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

void i18next.use(initReactI18next).init({
  resources: { zh: { [COMMON]: zh }, en: { [COMMON]: en } },
  lng: initialLang(),
  fallbackLng: 'zh',
  defaultNS: COMMON,
  fallbackNS: COMMON,
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false, prefix: '{', suffix: '}' },
  initAsync: false,
  returnNull: false,
});

/** 一个模块的词条：en 的键必须和 zh 一样 */
export interface ModuleStrings<K extends string = string> {
  zh: Record<K, string>;
  en: Record<K, string>;
}

export function defineStrings<const Z extends Record<string, string>>(zh: Z, en: Record<keyof Z & string, string>): ModuleStrings<keyof Z & string> {
  return { zh: zh as Record<keyof Z & string, string>, en };
}

/** 把模块的词条注册成命名空间（app/pages.ts 在启动时调用） */
export function registerStrings(ns: string, strings: ModuleStrings): void {
  i18next.addResourceBundle('zh', ns, strings.zh, true, true);
  i18next.addResourceBundle('en', ns, strings.en, true, true);
}

const langOf = (): Lang => (i18next.language === 'en' ? 'en' : 'zh');

export function setLang(lang: Lang): void {
  void i18next.changeLanguage(lang);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, lang);
  } catch {
    /* 存不了就算了，只是下次不记得 */
  }
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
}

/** 模块命名空间里的词条（菜单上的模块名字用） */
export function translateIn(ns: string, key: string, lang: Lang): string {
  return i18next.t(key, { ns, lng: lang });
}

export function translate(lang: Lang, key: MessageKey, vars?: Vars): string {
  return i18next.getFixedT(lang, COMMON)(key, vars);
}

/**
 * 板子回的失败 → 一句话：认识这个原因就说原因（why.<原因>），
 * 不认识（固件比网页新）就按类别说（kind.<类别>，带上原因的编号）。status 是回复的第 1 个字节，why 是第 2 个。
 */
export function whyText(lang: Lang, status: number, why: number): string {
  const at = { ns: COMMON, lng: lang };
  const known = `why.${why}`;
  if (i18next.exists(known, at)) {
    return i18next.t(known, at);
  }
  const kind = `kind.${status}`;
  return i18next.t(i18next.exists(kind, at) ? kind : 'kind.unknown', { ...at, n: why, status });
}

/**
 * 页面用的翻译。不给参数：只用公共词条；模块用 useT<自己的键>('模块 id')：先找模块的命名空间，再找公共的。
 * tc：带编号的词条（state.3、stop.8……），没有这个编号时用 fallback 并填上 {n}。why：板子回的失败说成一句话。
 */
export function useT<K extends string = never>(ns: string = COMMON) {
  const { i18n } = useTranslation(ns);
  const lang: Lang = i18n.language === 'en' ? 'en' : 'zh';
  const t = (key: MessageKey | K, vars?: Vars): string => i18next.t(key, { ...vars, ns, lng: lang });
  const tc = (prefix: string, code: number, fallback: MessageKey | K): string => {
    const key = `${prefix}.${code}`;
    return i18next.exists(key, { ns, lng: lang }) ? i18next.t(key, { ns, lng: lang }) : t(fallback, { n: code });
  };
  /** 板子回的失败（protocol/errors.ts 的 BoardReason：哪一类、原因）→ 一句话 */
  const why = (reason: { status: number; why: number }): string => whyText(lang, reason.status, reason.why);
  /** 一次失败（protocol/errors.ts 的 failureOf）→ 一句话：原因、没回复、连接断了，别的给原文 */
  const failure = (f: FailureWords): string =>
    'reason' in f ? why(f.reason) : 'lost' in f ? t(f.lost === 'timeout' ? 'error.timeout' : 'error.lost') : f.detail;
  /** 提示的占位：自己的 vars，加上板子回的原因填进 {reason}、一次失败填进 {error} */
  const noteVars = (note: { vars?: Vars; reason?: { status: number; why: number }; failure?: FailureWords }): Vars => ({
    ...note.vars,
    ...(note.reason && { reason: why(note.reason) }),
    ...(note.failure && { error: failure(note.failure) }),
  });
  return { lang, t, tc, why, failure, noteVars };
}

export const currentLang = langOf;
