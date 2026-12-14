import type { Lang, StepMode, StepStatus } from './data/types';

const STRINGS = {
  chapters: { zh: '章节' },
  chapter: { zh: '第 {n} 章' },
  step: { zh: '步骤' },
  parts: { zh: '本步零件' },
  notes: { zh: '注意事项' },
  play: { zh: '播放' },
  pause: { zh: '暂停' },
  prev: { zh: '上一步' },
  next: { zh: '下一步' },
  replay: { zh: '重播本步' },
  resetView: { zh: '复位视角' },
  mute: { zh: '静音' },
  unmute: { zh: '取消静音' },
  autoAdvance: { zh: '连续播放' },
  speed: { zh: '播放速度' },
  toggleChapters: { zh: '章节列表' },
  toggleDetails: { zh: '步骤说明' },
  loading: { zh: '正在加载模型…' },
  noAudio: { zh: '旁白加载失败，将按字幕播放。' },
  dragHint: { zh: '拖动旋转 · 滚轮缩放 · 右键平移' },
  morePartsSuffix: { zh: '等 {n} 个零件' },
  overall: { zh: '进度' },
  benchTitle: { zh: '动手操作区' },
  benchLeadWire: { zh: '按下面的清单把线接好。接好并接回电池以后，页面自动检查。' },
  benchChainNoPower: { zh: '现在还没有舵机应答，这是正常的：接好线、接回电池以后，这里会自动检查。' },
  benchStageDone: { zh: '这只已经是 ID {id} 了，下一只' },
  benchLeadLive: { zh: '动一动真实的机器人，画面里的模型会跟着动；对上了就自动通过。' },
  benchLeadCal: { zh: '按下面的步骤做：采样和保存都在这里完成。' },
  benchLead: { zh: '一只一只来：接好以后，页面自动检测并设置，然后进入下一只。' },
  benchLeadWaiting: { zh: '教程在等你做完当前这一步，完成后自动继续。' },
  benchLeadDone: { zh: '这一节的操作都完成了。' },
  needChromeTitle: { zh: '这一节需要电脑上的 Chrome 浏览器' },
  needChromeBody: { zh: '这一节要通过 USB 连接主控板、检测并设置舵机。你现在用的浏览器做不到（Safari、Firefox、手机和平板都不行）。请在电脑上用 Chrome 或 Edge 打开下面这个地址，再继续。前面的装配步骤不受影响。' },
  needSecureTitle: { zh: '请换一个地址打开本页' },
  needSecureBody: { zh: '浏览器只允许 https 或本机（localhost）页面连接 USB 设备。现在这个地址不行。请在接主控板的那台电脑上，用 localhost 或 https 地址打开本页。' },
  needChromeBanner: { zh: '这一节要连接主控板：请在电脑上用 Chrome 浏览器打开本页。' },
  needSecureBanner: { zh: '这个地址不能连接主控板：请用 localhost 或 https 地址打开本页。' },
  copyAddress: { zh: '复制本页地址' },
  getChrome: { zh: '下载 Chrome' },
  benchLooking: { zh: '正在等待主控板……接上 USB 线后会自动检测到。' },
  benchOpening: { zh: '正在连接主控板……' },
  benchDetect: { zh: '检测主控板' },
  benchDetectHint: { zh: '第一次使用：接好 USB 线，点“检测主控板”，在弹出的列表里选中主控板，再点“连接”。列表是空的，说明电脑没有认到主控板：换一个 USB 口或换一条能传数据的线。以后再接上就会自动检测。' },
  benchBoardFound: { zh: '已检测到主控板，固件应答正常' },
  benchDemoBoard: { zh: '已连接：演示板（模拟）' },
  benchLookingServo: { zh: '正在查找舵机……接好以后会自动找到。' },
  benchReconnect: { zh: '主控板没有连接：先用 USB 线把它接到电脑。' },
  benchUnplugTitle: { zh: '先拔下电池' },
  benchUnplugBody: { zh: '接下一条线之前，先把电池的 XT30 接头拔开。带电插线可能损坏舵机。' },
  benchUnplugWaiting: { zh: '正在等待电池断开……检测到断电后，这里会显示接线方法。' },
  benchPowerOff: { zh: '已断电，可以接线了。' },
  benchLookingSolo: { zh: '正在等待这只舵机……插好以后会自动检测并设置。没反应就把线拔出，停两秒再插。' },
  benchLookingChain: { zh: '正在检查连接：已连上 {n} / {total} 只。' },
  benchChainExtra: { zh: '总线上还有别的舵机在应答（ID {ids}）。它们不在这一节要检查的范围里。' },
  benchStepOff: { zh: '断开电池（建议这样做，更安全）' },
  benchStepOn: { zh: '接回电池（页面会自动检测并写入 ID）' },
  benchWriting: { zh: '检测到舵机（当前 ID {old}），正在写入 ID {id}……' },
  benchSetOkWire: { zh: 'ID {id} 设置成功。五只都设好了：先断开电池，再接线。' },
  benchSetOk: { zh: 'ID {id} 设置成功。断开电池，接下一只。' },
  benchSetOkLast: { zh: 'ID {id} 设置成功。' },
  benchLookingNext: { zh: '正在查找新接上的舵机……接好以后会自动找到。' },
  benchFoundOne: { zh: '找到了：一只舵机，当前 ID {id}。' },
  benchWrite: { zh: '写入 ID {id}' },
  benchNoNext: { zh: '还没有找到新接上的舵机。检查：短线两头都插到底了吗？电池接回去了吗？' },
  benchTooMany: { zh: '现在总线上有 {n} 只舵机（ID {ids}）。这一步只接一只：拔掉多出来的。' },
  benchNoServo: { zh: '还没有找到舵机。检查两处：电池接上了吗？舵机线两头都插到底了吗？' },
  handsOnSkip: { zh: '这一节已经做好了，跳过' },
  handsOnBanner: { zh: '轮到你动手了：做完“动手操作区”里当前这一步，检测到以后自动继续。' },
  demoTitle: { zh: '舵机 ID 工具（演示）' },
  demoFoot: { zh: '视频里只是演示。实际操作请打开网页版教程，工具就在页面右边。' },
  playHint: { zh: '点这里播放' },
  dataError: { zh: '教程数据有误' },
} as const;

export const STATUS_LABEL: Record<StepStatus, Record<Lang, string>> = {
  draft: { zh: '草稿 · 待实机核对' },
  placeholder: { zh: '待补充' },
  verified: { zh: '已核对' },
};

export const MODE_LABEL: Record<StepMode, Record<Lang, string>> = {
  assembly3d: { zh: '3D 装配' },
  guide: { zh: '操作图示' },
  wiring: { zh: '接线走线' },
};

export const NOTE_LABEL = {
  caution: { zh: '注意' },
  info: { zh: '提示' },
  placeholder: { zh: '待确认' },
} as const;

export function t(key: keyof typeof STRINGS, lang: Lang, vars: Record<string, string | number> = {}) {
  return STRINGS[key][lang].replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''));
}

export function formatTime(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
