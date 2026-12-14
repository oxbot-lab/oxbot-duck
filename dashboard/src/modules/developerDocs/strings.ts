import { defineStrings } from '../../i18n';

// 开发文档的文字不走 i18next：每段写成一对 [中文, 英文]（Pair），页面按界面语言挑；丝印、管脚名、图片地址两种语言共用。
// 每章的文字和它的页面放在一起（XxxPage.tsx，通信协议一章的在 protocolRef.ts、hostProtocol.ts），这里只放章名、连接页入口和几章共用的词。
export type Pair = readonly [string, string];
export const chapters = {
  devGuide: ['Oxbot Duck 接线与扩展', 'Oxbot Duck wiring and expansion'],
  audioDev: ['音频板', 'Audio board'],
  aio45Pins: ['AIO45 主控板', 'AIO45 main board'],
  hostProtocol: ['通信协议', 'Protocol'],
} as const;
export type Chapter = keyof typeof chapters;
export function chapterStrings(id: Chapter) {
  const [zh, en] = chapters[id];
  return defineStrings(
    { nav: zh, 'entry.title': '开发文档', 'entry.desc': '音频板、主控板引脚、扩展示例和通信协议' },
    { nav: en, 'entry.title': 'Developer docs', 'entry.desc': 'Audio board, main board pins, expansion examples and the protocol' },
  );
}

/** 几章共用的词：目录、图下的出处、两列接线表的表头 */
export const common = {
  contents: [
    '开发文档',
    'Developer docs',
  ],
  reference: [
    '原厂说明',
    'Manufacturer reference',
  ],
  marking: [
    '丝印',
    'Marking',
  ],
  connection: [
    '接法与用途',
    'Connection and function',
  ],
} as const;
