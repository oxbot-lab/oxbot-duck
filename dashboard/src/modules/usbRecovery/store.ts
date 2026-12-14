// 这一页自己的刷写状态，跟菜单里的"主控固件更新"那一份分开（固件模块的 createFirmwareFlash）。结果就在这一页上，刷完不用再占屏幕。

import { createFirmwareFlash } from '../firmware';

export const recoveryFlash = createFirmwareFlash({ owner: 'usbRecovery', keepResult: false });
