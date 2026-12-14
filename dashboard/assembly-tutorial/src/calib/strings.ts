// 教程实操区的标定提示。
import type { Lang } from '../data/types';

const S: Record<string, { zh: string }> = {
  start: { zh: '开始采样' },
  setZero: { zh: '把现在的位置设为零点' },
  zeroing: { zh: '正在设置零点：{n} / {total}，不要碰机器鸭……' },
  liveNow: { zh: '前后 {pitch}° · 左右 {roll}° · 转向 {yaw}°' },
  liveYaw: { zh: '转向是陀螺仪累加出来的相对角度：从检查开始时算起，会慢慢漂；机器鸭放平不动两秒后，画面自动回正。' },
  liveWait: { zh: '正在读取 IMU……' },
  liveNone: { zh: '读不到 IMU 的姿态。检查主控板连接；一直读不到就重新标定。' },
  liveMove: { zh: '还没看到明显的倾斜：把机器鸭倾到二十度以上，再放平。' },
  liveBack: { zh: '看到倾斜了。方向对的话，把机器鸭放平，就算检查通过。' },
  liveDone: { zh: '检查通过，画面已转到正对机器鸭。模型还在跟着机器鸭动，可以继续看。' },
  liveNoneJoints: { zh: '读不到舵机的位置。检查电池接着没有、主控板连着没有。' },
  liveJoints: { zh: '十五个关节现在的角度' },
  jointMove: { zh: '用手轻轻转动一个关节（在支架和夹具上，下巴最容易动）：画面里同一个关节应该同步、同方向地动。' },
  allMove: { zh: '已看到 {n} / 15 个关节动过。还没动的：{left}。每个关节都用手转一下，再把机器鸭前后左右倾一倾。' },
  jointWrong: { zh: '画面里动的不是同一个关节，或者方向相反？' },
  allWrong: { zh: '哪个关节或者倾斜方向对不上？' },
  redoJoints: { zh: '重新设置舵机零点' },
  liveWrong: { zh: '方向不对，或者放平时画面里是歪的？' },
  redoImu: { zh: '重新标定 IMU' },
  notAccepted: { zh: '这次没有采上。' },
  whatToDo: { zh: '怎么做：' },
  again: { zh: '重新采样' },
  cancel: { zh: '取消' },
  save: { zh: '保存到主控板' },
  reading: { zh: '正在读取主控板上的标定……' },
  sampling: { zh: '采样中 {elapsed} / {total} 秒，不要碰机器鸭' },
  noseReady: { zh: '低头这一步采好了：前倾 {angle}°。' },
  limp: { zh: '让机器鸭松力' },
  centreFailed: { zh: '回中没有完成：{error}。检查电池和接线后再试。' },
  redoLevel: { zh: '重新采“放平”' },
  colJoint: { zh: '舵机' }, colOld: { zh: '现在' }, colNew: { zh: '新零点' }, colChange: { zh: '变化' },
  mount: { zh: '安装角偏差：横滚 {roll}°，俯仰 {pitch}°，偏航 {yaw}°' },

};

export function cs(key: string, lang: Lang, vars: Record<string, string | number> = {}): string {
  const text = S[key]?.[lang] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? ''));
}
