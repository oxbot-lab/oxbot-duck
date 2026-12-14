// 浅色、深色。默认跟随系统；顶栏的按钮（app/BarParts.tsx）切到另一种，记在 localStorage（和语言一样）。
// 选过的写在 <html data-theme>，theme.css 的 light-dark() 按它取值；没写就跟随系统。
// 切回和系统一样的那种时不再记着：之后又跟着系统变。
// index.html 里有一小段脚本在样式生效前先设上 data-theme，刷新时不会先闪一下另一种。它用的键和这里的 THEME_KEY 一样（测试检查）。

import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';

export const THEME_KEY = 'oxduck-configurator.theme';

/** 存着的值：只认 light、dark，别的当没选 */
export const parseTheme = (value: string | null | undefined): Theme | null => (value === 'light' || value === 'dark' ? value : null);

/** 现在是浅色时切到深色，反过来也一样；切到和系统一样的那种就不记着（null） */
export function nextChoice(current: Theme, system: Theme): Theme | null {
  const next: Theme = current === 'dark' ? 'light' : 'dark';
  return next === system ? null : next;
}

const darkQuery = (): MediaQueryList | undefined => globalThis.matchMedia?.('(prefers-color-scheme: dark)');
const systemTheme = (): Theme => (darkQuery()?.matches ? 'dark' : 'light');
const chosen = (): Theme | null => parseTheme(document.documentElement.dataset.theme);
/** 页面现在实际是哪种 */
const currentTheme = (): Theme => chosen() ?? systemTheme();

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const query = darkQuery();
  query?.addEventListener('change', listener);
  return () => {
    listeners.delete(listener);
    query?.removeEventListener('change', listener);
  };
}

/** 页面现在是浅色还是深色：选过的按选的，没选过跟着系统，系统改了也跟着变 */
export const useTheme = (): Theme => useSyncExternalStore(subscribe, currentTheme);

/**
 * 启动时设上存着的选择。平时 index.html 的脚本已经设好了；这里是那段脚本没跑的时候（比如服务器不让跑内联脚本）补上，
 * 晚一点、会闪一下，但选的不会丢
 */
export function initTheme(): void {
  if (chosen()) {
    return;
  }
  try {
    const saved = parseTheme(globalThis.localStorage?.getItem(THEME_KEY));
    if (saved) {
      document.documentElement.dataset.theme = saved;
    }
  } catch {
    /* 读不了就跟随系统 */
  }
}

export function toggleTheme(): void {
  const choice = nextChoice(currentTheme(), systemTheme());
  const root = document.documentElement;
  if (choice) {
    root.dataset.theme = choice;
  } else {
    delete root.dataset.theme;
  }
  try {
    if (choice) {
      globalThis.localStorage?.setItem(THEME_KEY, choice);
    } else {
      globalThis.localStorage?.removeItem(THEME_KEY);
    }
  } catch {
    /* 存不了就算了，只是下次不记得 */
  }
  listeners.forEach((l) => l());
}
