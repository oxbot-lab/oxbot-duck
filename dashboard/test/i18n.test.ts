import { expect, test } from 'vitest';
import { MODULES } from '../src/app/pages';
import { FIRMWARE_RELEASES } from '../src/modules/firmware/releases';
import type { ReleaseNotes } from '../src/modules/types';
import { en } from '../src/i18n/en';
import { zh } from '../src/i18n/zh';
import { Reply, replyOf, Why } from '../src/protocol/commands';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** 每一版固件更新了什么（发布列表里的 notes），和词条一样查：键是"版本.第几条" */
const notesTable = (ns: string, releases: readonly { version: string; notes: ReleaseNotes }[]): [string, Record<string, string>, Record<string, string>] => {
  const table = (lang: 'zh' | 'en') => Object.fromEntries(releases.flatMap((r) => r.notes[lang].map((line, i) => [`${r.version}.${i}`, line])));
  return [ns, table('zh'), table('en')];
};

/** 公共词条，加上每个模块自己的（命名空间 = 模块 id），加上固件每一版的说明 */
const TABLES: [string, Record<string, string>, Record<string, string>][] = [
  ['common', zh, en],
  ...MODULES.map((m): [string, Record<string, string>, Record<string, string>] => [m.id, m.strings.zh, m.strings.en]),
  notesTable('firmware.notes', FIRMWARE_RELEASES),
];

test('两种语言的键和占位符一样（公共词条和每个模块的）', () => {
  for (const [ns, zhTable, enTable] of TABLES) {
    expect(Object.keys(enTable).sort(), ns).toEqual(Object.keys(zhTable).sort());
    for (const key of Object.keys(zhTable)) {
      expect(placeholders(enTable[key]!), `${ns}:${key}`).toEqual(placeholders(zhTable[key]!));
    }
  }
});

// 页面上怎么叫（用户 2026-11-29 定的）：整机叫 Oxbot Duck，电路板叫主控板。中文引号用“”，英文里没有全角标点
test('叫法和标点：中文不说机器人、板子、机器鸭、鸭子，引号用“”；英文不说 robot、单独的 duck', () => {
  const zhWords = /机器人|板子|机器鸭|鸭子/;
  const zhQuotes = /["「」]/;
  const enWords = /\brobots?\b|(?<!Oxbot )\b[Dd]ucks?\b(?!-onboard)/;
  const enFullWidth = /[（），：；。“”「」～、]/;
  const bad: string[] = [];
  for (const [ns, zhTable, enTable] of TABLES) {
    for (const [key, text] of Object.entries(zhTable)) {
      if (zhWords.test(text) || zhQuotes.test(text)) {
        bad.push(`zh ${ns}:${key} ${text}`);
      }
    }
    for (const [key, text] of Object.entries(enTable)) {
      if (enWords.test(text) || enFullWidth.test(text)) {
        bad.push(`en ${ns}:${key} ${text}`);
      }
    }
  }
  expect(bad).toEqual([]);
});

test('固件的每个编号都有文字', () => {
  const table = (ns: string) => TABLES.find(([id]) => id === ns)![1];
  const need = (ns: string, prefix: string, from: number, to: number) => {
    for (let n = from; n <= to; n++) {
      expect(`${prefix}.${n}` in table(ns), `${ns}:${prefix}.${n}`).toBe(true);
    }
  };
  // 走路状态、停止原因、每个状态的提示：test/protocol/numbers.test.ts 拿固件的编号核对，一个不多一个不少
  need('calibration', 'calStorage', 0, 5);
  need('calibration', 'calSource', 0, 2);
  need('overview', 'servoResult', 0, 3);
  need('models', 'slotState', 0, 4); // MODELS 回复偏移 3
  need('common', 'model', 0, 5); // STATUS 偏移 500/504/508
  need('auxPort', 'role', 1, 3); // AUX_PORT 的用途（duck-onboard include/aux_port.h aux_port_role_t）
  need('auxPort', 'roleHint', 1, 3);
  need('auxPort', 'source', 0, 2); // AUX_PORT 回复偏移 12
  for (const q of [0x3f, 0x42, 0x43, 0x47, 0x48, 0x49]) {
    expect(`audioQuery.${q}` in table('sound'), `audioQuery.${q}`).toBe(true); // 页面"查询音频板"的每一项
  }
});

test('板子回的失败：每个原因都有一句话（两种语言），不认识的原因按类别说', async () => {
  const { whyText } = await import('../src/i18n');
  // 原因表里的每一项（protocol/commands.ts 的 Why）都有 why.<编号>，说出来的就是那一句
  for (const [name, why] of Object.entries(Why)) {
    expect(`why.${why}` in zh, `${name} (${why})`).toBe(true);
    expect(whyText('zh', replyOf(why), why), name).toBe((zh as Record<string, string>)[`why.${why}`]);
    expect(whyText('en', replyOf(why), why), name).toBe((en as Record<string, string>)[`why.${why}`]);
  }
  // 词条里没有多出来的编号：原因表删了一项，这里也要删
  const texts = Object.keys(zh).filter((key) => key.startsWith('why.')).map((key) => Number(key.slice(4)));
  expect(texts.sort((a, b) => a - b)).toEqual(Object.values(Why).sort((a, b) => a - b));
  // 几个常见的原因说的是什么
  expect(whyText('zh', Reply.NOT_NOW, Why.WALKING)).toBe('正在上力：先把上力开关（CH5）拨到关，或者点“松力”');
  expect(whyText('zh', Reply.NOT_NOW, Why.LEASED)).toBe('有程序正在直接控制舵机：等它停下，或者点“松力”');
  expect(whyText('zh', Reply.NOT_NOW, Why.FLASH_BUSY)).toBe('存储芯片正忙：过几秒再试');
  expect(whyText('zh', Reply.FAILED, Why.SERVO_REPLY)).toContain('同编号');
  expect(whyText('zh', Reply.NO_COMMAND, Why.ABSENT)).toContain('外接设备');
  // 固件比网页新、原因不认识：按类别说（编号不写进话里）；类别也不认识就照实说
  for (const status of [Reply.BAD_FRAME, Reply.NO_COMMAND, Reply.BAD_REQUEST, Reply.NOT_NOW, Reply.FAILED]) {
    expect(`kind.${status}` in zh, `kind.${status}`).toBe(true);
  }
  expect(whyText('zh', Reply.NOT_NOW, 90)).toBe('现在不行：过一会儿再试');
  expect(whyText('zh', Reply.FAILED, 200)).toBe('做了，但没成');
  expect(whyText('en', Reply.BAD_REQUEST, 60)).toBe('Wrong request: the page and the main firmware probably do not match');
  expect(whyText('zh', 9, 250)).toBe('主控板回了一个不认识的错误');
});

test('i18next：{n} 占位符、点号键、模块命名空间回退到公共词条', async () => {
  const { default: i18next } = await import('i18next');
  const { registerStrings, translate, defineStrings } = await import('../src/i18n');
  expect(translate('zh', 'link.stale', { n: 3 })).toBe('连接不稳：3 次没收到回复');
  expect(translate('en', 'motion.2')).toBe(en['motion.2']);
  registerStrings('demo-module', defineStrings({ 'x.hello': '你好 {who}' }, { 'x.hello': 'Hi {who}' }));
  expect(i18next.t('x.hello', { ns: 'demo-module', lng: 'en', who: 'duck' })).toBe('Hi duck');
  expect(i18next.t('motion.2', { ns: 'demo-module', lng: 'zh' })).toBe(zh['motion.2']);
});
