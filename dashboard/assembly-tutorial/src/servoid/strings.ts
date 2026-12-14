import type { Lang } from '../data/types';

const S = {
  title: '舵机 ID 工具',
  lead: '每次只新接一只舵机：接上，扫描，写入编号。',
  connect: '连接 AIO45（USB）',
  demo: '模拟主控板',
  disconnect: '断开',
  unsupported: '请用电脑上的 Chrome 通过 localhost 或 HTTPS 打开教程。',
  connected: '已连接：',
  demoBoard: '演示板（模拟）',
  scan: '扫描舵机',
  rescan: '再扫描一次',
  scanning: '正在扫描 {done}/{total}',
  plug: '演示：接上一只新舵机',
  none: '没有发现舵机。检查电池有没有接上、线有没有插到底。',
  noNew: '没有发现新舵机。接上下一只，再扫描。',
  many: '发现 {n} 只还没有编号的舵机（ID {ids}）。一次只能新接一只：拔掉多出来的，再扫描。',
  fresh: '发现一只待设置的舵机，当前 ID {id}。',
  setTo: '写入编号',
  done: '写好了：ID {old} → {id}。接上下一只舵机，再扫描。',
  allDone: '这一步的舵机都已经编好号了。',
  voltage: '总线电压 {v} V',
  clash: '有几只舵机在用同一个 ID，多半是一次新接了不止一只。只留一只新舵机，拔掉其余的，再扫描。',
  busError: '舵机总线出错。检查电池和接线。',
  timeout: '板子没有回答。检查 USB 线，重新连接。',
  closed: '连接断开了。',
  failed: '出错了：{error}',
  problem_idTaken: 'ID {id} 已经有舵机在用了。',
  problem_gone: 'ID {id} 的舵机没有回答，检查接线后重新扫描。',
  problem_unsupported: '这只舵机不是 HD-1910，不能在这里设置。',
  problem_other: '写入没有成功（{problem}）。重新扫描后再试一次。',
  legend: '本步要设置的编号',
} satisfies Record<string, string>;

export function say(_lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const entry = (S as Record<string, string>)[key] ?? S.problem_other;
  return entry.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
}
