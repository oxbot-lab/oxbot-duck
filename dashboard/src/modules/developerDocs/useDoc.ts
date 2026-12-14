import { useLocation } from 'react-router';
import { useT } from '../../i18n';

/** 一章里要用的：i 是从 Pair 里取哪种语言，word 按界面语言挑字；prefix 是本手册别的章的网址前缀（从连接页进来是 /tool/） */
export function useDoc() {
  const { lang } = useT();
  const en = lang === 'en';
  const i: 0 | 1 = en ? 1 : 0;
  const offline = useLocation().pathname.startsWith('/tool/');
  return { en, i, word: (zh: string, english: string) => (en ? english : zh), offline, prefix: offline ? '/tool/' : '/' };
}
