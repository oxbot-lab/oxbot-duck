// 所有实操步骤共用一次连接，编号、接线和标定都看到同一块板子。
import { create } from 'zustand';
import { BoardLink, usbSupported } from './board';
import { Why } from '../../../src/protocol/commands';
import { whyText } from '../../../src/i18n';
import { DemoLink } from './demo';
import { ProtocolError, ReplyError, TimeoutError } from '../../../src/protocol/errors';
import type { Link } from './board';
import { ServoBus, ServoSetup, SetupError } from '../../../src/modules/servoSetup/flow';

export type Note = { tone: 'ok' | 'warn' | 'error'; key: string; vars?: Record<string, string | number> };

class ClashError extends Error {}

/** 同一个 ID 的两只舵机一起回答会把回复搅乱。 */
const isClash = (error: unknown): boolean => error instanceof ProtocolError || (error instanceof ReplyError && error.why === Why.SERVO_REPLY);

function noteFor(error: unknown): Note {
  if (error instanceof ClashError) return { tone: 'warn', key: 'clash' };
  if (error instanceof SetupError) return { tone: 'error', key: `problem_${error.problem}`, vars: { ...error.vars, problem: error.problem } };
  if (error instanceof ReplyError) {
    if (error.why === Why.SERVO_BUS) return { tone: 'error', key: 'busError' };
    return { tone: 'error', key: 'failed', vars: { error: whyText('zh', error.status, error.why) } };
  }
  if (error instanceof TimeoutError) return { tone: 'error', key: 'timeout' };
  return { tone: 'error', key: 'failed', vars: { error: error instanceof Error ? error.message : String(error) } };
}

interface BenchState {
  link: Link | null;
  demo: boolean;
  /** 最近一次扫到的舵机编号。新连接上还没有扫过时是 null。 */
  found: number[] | null;
  voltage: number | null;
  busy: [number, number] | true | null;
  note: Note | null;
  /** 正在选口或自动连接。 */
  opening: boolean;

  /** 首次连接需要用户点击，Chrome 显示串口选择框。 */
  connect(): Promise<void>;
  /** 寻找上次授权过的机器鸭。 */
  detect(): Promise<void>;
  useDemo(): void;
  disconnect(): void;
  /** 在模拟总线上接入一颗出厂状态的舵机。 */
  plugDemoServo(): void;
  /** 模拟电池断开，当前总线上没有舵机回答。 */
  clearDemoBus(): void;
  /** 模拟移动线缆，切换到一颗新舵机或指定的整条链。 */
  demoSolo(): void;
  demoChain(ids: number[]): void;
  /** quiet 用于后台扫描，保留提示且不显示扫描计数。 */
  scan(quiet?: boolean): Promise<void>;
  writeId(old: number, target: number): Promise<void>;
  clearNote(): void;
}

export const useBench = create<BenchState>((set, get) => {
  let manualDisconnect = false;
  let generation = 0;
  const setLink = (link: BoardLink | DemoLink | null) => set({ link, demo: link instanceof DemoLink, found: null, voltage: null, busy: null });
  const onClosed = (link: BoardLink) => {
    if (get().link !== link) return;
    setLink(null);
    set({ note: { tone: 'warn', key: 'closed' } });
  };
  const open = async (pick: boolean) => {
    if (get().opening || get().link || (!pick && (manualDisconnect || !usbSupported()))) return;
    if (pick) manualDisconnect = false;
    const attempt = ++generation;
    set({ opening: true, ...(pick ? { note: null } : {}) });
    try {
      const link = pick ? await BoardLink.open('usb', onClosed) : await BoardLink.openGranted(onClosed);
      if (link && generation === attempt) { setLink(link); set({ note: null }); }
      else if (link) await link.close();
    } catch (error) {
      if (generation === attempt && !(error instanceof DOMException && error.name === 'NotFoundError')) set({ note: noteFor(error) });
    } finally {
      if (generation === attempt) set({ opening: false });
    }
  };
  const run = async (work: (setup: ServoSetup, update: (patch: Partial<BenchState>) => void) => Promise<void>, quiet = false) => {
    const { link, busy } = get();
    if (!link || busy) return;
    const update = (patch: Partial<BenchState>) => { if (get().link === link) set(patch); };
    update(quiet ? { busy: true } : { busy: true, note: null });
    try { await work(new ServoSetup(new ServoBus(link)), update); }
    catch (error) { update({ note: noteFor(error) }); }
    finally { update({ busy: null }); }
  };
  return {
    link: null, demo: false, found: null, voltage: null, busy: null, note: null, opening: false,

    connect: () => open(true),
    detect: () => open(false),
    useDemo() {
      if (get().link) return;
      ++generation;
      set({ note: null, opening: false });
      setLink(new DemoLink());
    },
    disconnect() {
      manualDisconnect = true;
      ++generation;
      const { link } = get();
      setLink(null);
      set({ note: null, opening: false });
      if (link instanceof BoardLink || link instanceof DemoLink) void link.close();
    },
    plugDemoServo() {
      const { link } = get();
      if (link instanceof DemoLink) { link.plugFactoryServo(); set({ note: null }); }
    },
    demoSolo() { const { link } = get(); if (link instanceof DemoLink) link.setBus([1]); },
    demoChain(ids) { const { link } = get(); if (link instanceof DemoLink) link.setBus(ids); },
    clearDemoBus() {
      const { link } = get();
      if (link instanceof DemoLink) link.clearBus();
    },
    scan: (quiet = false) => run(async (setup, update) => {
      try {
        const ids = await setup.scan((done, total) => {
          if (!quiet && (done % 8 === 0 || done === total)) update({ busy: [done, total] });
        });
        const voltage = ids.length ? (await setup.inspect(ids[0]!)).voltage : null;
        update({ found: ids, voltage, ...(quiet && get().note?.key === 'clash' ? { note: null } : {}) });
      } catch (error) {
        // 扫描失败后之前的编号不可用于自动写入，必须等下一次完整扫描。
        update({ found: null, voltage: null });
        throw isClash(error) ? new ClashError() : error;
      }
    }, quiet),
    writeId: (old, target) => run(async (setup, update) => {
      const after = await setup.changeId(old, target);
      update({ found: [...(get().found ?? []).filter((id) => id !== old), after.id].sort((a, b) => a - b), note: { tone: 'ok', key: 'done', vars: { old, id: after.id } } });
    }),
    clearNote: () => set({ note: null }),
  };
});

// 离开教程先放开串口，也让尚未返回的选口请求作废。
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => useBench.getState().disconnect());

/** 实操区显示时寻找已获授权的主控板，插入事件之外每两秒检查一次。 */
export function watchForBoard(): () => void {
  if (!usbSupported()) return () => {};
  const look = () => { void useBench.getState().detect(); };
  look();
  navigator.serial.addEventListener('connect', look);
  const timer = window.setInterval(look, 2000);
  return () => { navigator.serial.removeEventListener('connect', look); window.clearInterval(timer); };
}

/** 实操区等待特定舵机时定期扫描，写编号期间暂停。 */
export function watchForServo(satisfied: (found: number[] | null) => boolean): () => void {
  let stopped = false;
  let timer = 0;
  const look = async () => {
    const { link, busy, found } = useBench.getState();
    if (link && !busy && !satisfied(found)) await useBench.getState().scan(true);
    if (!stopped) timer = window.setTimeout(() => { void look(); }, 1200);
  };
  void look();
  return () => { stopped = true; window.clearTimeout(timer); };
}

/** 开发环境或显式加 ?sim=1 时可用模拟板。 */
export const simulationAllowed = (): boolean =>
  import.meta.env.DEV || (typeof location !== 'undefined' && new URLSearchParams(location.search).get('sim') === '1');
