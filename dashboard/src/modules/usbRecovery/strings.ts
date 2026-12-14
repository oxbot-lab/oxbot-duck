// 用 USB 救回主控模块的词条（i18next 命名空间 usbRecovery）。en 的键必须和 zh 一样，defineStrings 检查。
// 卡片上的字是固件模块的（命名空间 firmware），这里只有这一页自己的。

import { defineStrings } from '../../i18n';

export const strings = defineStrings(
  {
    'nav': '用 USB 救回主控板',
    'hold.label': '正在用 USB 救回主控板',
    'entry.title': '用 USB 救回主控板',
    'entry.desc': '主控板没反应、安装到一半断了，或者要装自己的固件时用',
    'how.title': '先让主控板进刷写模式',
    'how.1': '拔掉 USB 线和电池：只拔 USB 线的话，主控板还有电，不会重启。',
    'how.2': '按住主控板上的 BOOT 键插上 USB 线，再松开。不管原来是什么固件，主控板都会进刷写模式。',
    'how.3': '在下面选固件，点“安装固件”。',
  },
  {
    'nav': 'Recover the main board over USB',
    'hold.label': 'Recovering the main board over USB',
    'entry.title': 'Recover the main board over USB',
    'entry.desc': 'When the main board does not respond, an install stopped halfway, or you want your own firmware',
    'how.title': 'First put the main board into flashing mode',
    'how.1': 'Unplug USB and the battery: with only USB unplugged the main board stays powered and does not restart.',
    'how.2': 'Hold the BOOT button on the main board while plugging USB back in, then let go. Whatever firmware it had, the main board enters flashing mode.',
    'how.3': 'Choose a firmware below and click "Install firmware".',
  },
);

export type UsbRecoveryKey = keyof typeof strings.zh;
