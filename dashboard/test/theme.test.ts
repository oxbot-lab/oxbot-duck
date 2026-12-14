// 浅色、深色（src/ui/theme.css、src/ui/theme.ts）：颜色只写在 theme.css 的 :root 里，样式里一律用变量，
// 加样式时就不会只顾了一种颜色。

import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { nextChoice, parseTheme, THEME_KEY } from '../src/ui/theme';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/;

/** 去掉注释和 data URI（下拉框的箭头是一张 SVG，用不了变量）；剩下的每一行 */
const ruleLines = (css: string): string[] =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/url\("data:[^"]*"\)/g, 'url()')
    .split('\n');

const withColor = (lines: string[]) => lines.map((l, i) => `${i + 1}: ${l.trim()}`).filter((l) => COLOR.test(l.replace(/^\d+: /, '')));

test('app.css 不写死颜色，都用 theme.css 的变量', () => {
  expect(withColor(ruleLines(read('src/ui/app.css')))).toEqual([]);
});

test('theme.css 的颜色只在开头的 :root 里定义', () => {
  const css = read('src/ui/theme.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const start = css.indexOf(':root {');
  const end = css.indexOf('\n}', start);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = css.slice(0, start) + css.slice(end + 2);
  expect(withColor(ruleLines(rest))).toEqual([]);
});

test('选过的主题只认 light、dark', () => {
  expect(parseTheme('dark')).toBe('dark');
  expect(parseTheme('light')).toBe('light');
  for (const junk of [null, undefined, '', 'Dark', 'system']) {
    expect(parseTheme(junk)).toBeNull();
  }
});

test('切换：切到另一种；切到和系统一样的那种就不记着，又跟着系统', () => {
  expect(nextChoice('light', 'light')).toBe('dark');
  expect(nextChoice('dark', 'light')).toBeNull();
  expect(nextChoice('dark', 'dark')).toBe('light');
  expect(nextChoice('light', 'dark')).toBeNull();
});

test('index.html 里先设主题的脚本用的键和 theme.ts 一样', () => {
  expect(read('index.html')).toContain(`localStorage.getItem('${THEME_KEY}')`);
});
