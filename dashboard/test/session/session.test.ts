import { afterEach, describe, expect, test, vi } from 'vitest';
import type { SessionListener } from '../../src/session/session';
import { DuckSession } from '../../src/session/session';
import { calibrationModule } from '../../src/modules/calibration';
import { soundModule } from '../../src/modules/sound';
import { NEVER_SENT, Op, Reply, Why } from '../../src/protocol/commands';
import type { DuckStatus } from '../../src/protocol/status';
import type { DuckDebug } from '../../src/protocol/debug';
import type { DuckInfo } from '../../src/protocol/info';
import { FakeDuck } from '../../src/sim/fakeDuck';
import type { SimHandler } from '../../src/sim/handler';
import type { Port, Transport } from '../../src/transport/transport';
import { flush } from '../helpers';

const sessions: DuckSession[] = [];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 模拟板子上装着标定和声音两个模块的处理器：INFO 的命令表里就有 CALIBRATE、SOUND */
const MODULES = [calibrationModule, soundModule];

async function connect(port: Port, walking = false, handlers: SimHandler[] = MODULES.flatMap((m) => m.createSim!())) {
  let now = 0;
  const duck = new FakeDuck({ port, walking, latency: 'instant', clock: () => now, handlers });
  const seen = { statuses: [] as DuckStatus[], info: null as DuckInfo | null, infos: 0, calibration: null as unknown, debug: undefined as DuckDebug | null | undefined, closed: false, log: [] as string[] };
  const listener: SessionListener = {
    info: (i) => {
      seen.info = i;
      seen.infos += 1;
      seen.log.push('info');
    },
    rebooted: () => seen.log.push('rebooted'),
    status: (s) => seen.statuses.push(s),
    calibration: (c) => (seen.calibration = c),
    debug: (d) => (seen.debug = d),
    rc: () => {},
    health: () => {},
    closed: () => (seen.closed = true),
  };
  const session = new DuckSession(duck, listener);
  sessions.push(session);
  await session.start();
  await flush();
  return { duck, session, seen, tick: (ms: number) => (now += ms) };
}

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.close();
  }
});

describe('连接会话（对模拟板子）', () => {
  test('连上以后先读 INFO（只读一次），再读状态、关节标定；命令表里有板子会回答的命令', async () => {
    const { seen, duck } = await connect('ble');
    expect(seen.statuses[0]?.state).toBe(1);
    expect(seen.calibration).toMatchObject({ calibrated_on: '20261113' });
    expect(seen.info).toMatchObject({ info_version: 1, firmware: '0.1.0-dev', commit: 'bb0d6f16', board: 'flow-aio45', serial: '00112233445566778899AABB', reset_flags: 0x0c });
    const { commands } = seen.info as DuckInfo;
    expect(commands).toMatchObject({ [Op.INFO]: 1, [Op.STATUS]: 1, [Op.DEBUG]: 1, [Op.CALIBRATE]: 1, [Op.SOUND]: 1, [Op.BOOTLOADER]: 1 });
    // STATUS 是小的那一版（102 字节）；DEBUG 连上以后读一次：走路模型的自检、指纹，和主频
    expect(seen.statuses[0]).toMatchObject({ version: 1, bus_user: 0 });
    expect(seen.debug).toMatchObject({ version: 1, cpu_mhz: 144, model_sha: 'a616a11a', weights: 2 });
    expect(duck.received.get(Op.DEBUG)).toBe(1);
    expect(seen.infos).toBe(1);
    expect(duck.received.get(Op.INFO)).toBe(1);
    // 关节表从 CALIBRATE 的"读正在用的"拿，只读这一次；不再发命令试探：声音一条都没发过
    expect(duck.received.get(Op.CALIBRATE)).toBe(1);
    expect(duck.received.get(Op.SOUND)).toBeUndefined();
  });

  test('命令表说的和板子做的一样：表里没有的命令回 NO_COMMAND（带着为什么没有），有的不回', async () => {
    const { seen, session } = await connect('usb', false, []);
    const { commands } = seen.info as DuckInfo;
    // 没装标定模块时模拟板子自己回答连接要的关节表（CALIBRATE 的"读正在用的"）
    expect(commands[Op.CALIBRATE]).toBe(1);
    expect(seen.calibration).toMatchObject({ calibrated_on: '20261113' });
    expect(commands[Op.SOUND]).toBeUndefined();
    await expect(session.request(Op.SERVO_INFO)).rejects.toMatchObject({ status: Reply.NO_COMMAND, why: Why.ABSENT });
    // SOUND、RX_BIND 没有时，原因说的是缺哪一样：GPS 插座没设成语音板、板上没有接收机
    await expect(session.request(Op.SOUND)).rejects.toMatchObject({ status: Reply.NO_COMMAND, why: Why.ABSENT });
    await expect(session.request(Op.RX_BIND)).rejects.toMatchObject({ status: Reply.NO_COMMAND, why: Why.ABSENT });
    const full = await connect('usb');
    for (const opcode of Object.keys((full.seen.info as DuckInfo).commands).map(Number)) {
      if (opcode === Op.BOOTLOADER || opcode === Op.DISARM) {
        continue; // 这两条会真的重启、松力，别的测试管
      }
      await full.session.request(opcode as never).catch((error: unknown) => {
        expect((error as { status?: number }).status, `opcode ${opcode}`).not.toBe(Reply.NO_COMMAND);
      });
    }
  });

  test('按端点的节奏：模块轮询、连续读，USB 快、蓝牙慢', async () => {
    const usb = await connect('usb');
    const ble = await connect('ble');
    expect(usb.session.timing.bulkEveryMs).toBeLessThan(ble.session.timing.bulkEveryMs);
    expect(usb.session.timing.pollEveryMs).toBeLessThan(ble.session.timing.pollEveryMs);
  });

  test('松力：停止原因是 8，蓝牙、USB 都一样', async () => {
    for (const [port, reason] of [['ble', 8], ['usb', 8]] as const) {
      const { session, seen } = await connect(port, true);
      expect(seen.statuses[0]?.state).toBe(3);
      await session.stop();
      const s = await session.client.request(Op.STATUS);
      expect([s[1], s[2]]).toEqual([4, reason]);
    }
  });

  test('配置器不该发的命令（KEEPALIVE），模拟板子在哪个口都回 NO_COMMAND 并记一次', async () => {
    for (const port of ['usb', 'ble'] as const) {
      const { duck, session } = await connect(port);
      // 真固件在两个口都认 KEEPALIVE；模拟板子拒绝它，是为了抓住配置器误发
      await expect(session.client.request(NEVER_SENT[0] as never)).rejects.toMatchObject({ status: Reply.NO_COMMAND, why: Why.ABSENT });
      expect(duck.forbiddenSeen).toBe(1);
    }
  });

  test('暂停轮询：期间不读状态，恢复后接着读；恢复两次只算一次', async () => {
    const { duck, session } = await connect('usb');
    const statuses = () => duck.received.get(Op.STATUS) ?? 0;
    const resume = await session.pausePolling();
    const paused = statuses();
    await sleep(3 * session.timing.statusEveryMs);
    expect(statuses()).toBe(paused);
    const resumeOther = await session.pausePolling();
    resume();
    resume();
    await sleep(3 * session.timing.statusEveryMs);
    expect(statuses()).toBe(paused);
    resumeOther();
    await sleep(3 * session.timing.statusEveryMs);
    expect(statuses()).toBeGreaterThan(paused);
  });

  test('暂停轮询：等正在读的那次状态回来才返回', async () => {
    const duck = new FakeDuck({ port: 'ble', latency: 'instant', clock: () => 0, handlers: [] });
    // 板子的回复先扣住，模拟一次读状态正在等回复
    let hold = false;
    const held: Uint8Array[] = [];
    let deliver: (chunk: Uint8Array) => void = () => {};
    const transport: Transport = {
      port: duck.port,
      simulated: true,
      name: duck.name,
      start: (events) => {
        deliver = events.data;
        return duck.start({ ...events, data: (chunk) => (hold ? void held.push(chunk) : events.data(chunk)) });
      },
      write: (bytes) => duck.write(bytes),
      close: () => duck.close(),
    };
    const session = new DuckSession(transport, { status: () => {}, calibration: () => {}, rc: () => {}, info: () => {}, debug: () => {}, health: () => {}, closed: () => {} });
    sessions.push(session);
    await session.start();
    hold = true;
    await vi.waitUntil(() => held.length > 0, { timeout: 2000 });
    let paused = false;
    const pausing = session.pausePolling().then((resume) => {
      paused = true;
      return resume;
    });
    await flush();
    expect(paused).toBe(false);
    hold = false;
    held.splice(0).forEach((chunk) => deliver(chunk));
    (await pausing)();
    expect(paused).toBe(true);
  });

  test('板子重启过、蓝牙没断（开机时间倒退）：先说一声，再重读 INFO、关节表、DEBUG；之后照常轮询，不再重读', async () => {
    const { duck, session, seen, tick } = await connect('ble');
    tick(5000);
    await vi.waitUntil(() => seen.statuses.at(-1)?.now_ms === 5000, { timeout: 2000 });
    expect(seen.log).toEqual(['info']);
    duck.reboot();
    await vi.waitUntil(() => seen.infos === 2, { timeout: 2000 });
    expect(seen.log).toEqual(['info', 'rebooted', 'info']);
    expect([Op.INFO, Op.CALIBRATE, Op.DEBUG].map((op) => duck.received.get(op))).toEqual([2, 2, 2]);
    expect(seen.calibration).toMatchObject({ calibrated_on: '20261113' });
    expect(seen.debug).toMatchObject({ cpu_mhz: 144 });
    tick(1000);
    await vi.waitUntil(() => seen.statuses.at(-1)?.now_ms === 1000, { timeout: 2000 });
    await sleep(2 * session.timing.statusEveryMs);
    expect(seen.log).toEqual(['info', 'rebooted', 'info']);
  });

  test('走路模型换了（位置 0 的状态变了）：重读 DEBUG，概览页上的指纹、自检误差跟着变；不变就不读', async () => {
    const { duck, session, seen } = await connect('usb');
    expect(duck.received.get(Op.DEBUG)).toBe(1);
    // 上传走路模型时这个位置先是"没有"（0），装好了回到"就绪"（1），轮询读到的就是 1
    const status = seen.statuses.at(-1)!;
    session.publishStatus({ ...status, model_status: [0, ...status.model_status.slice(1)] });
    await vi.waitUntil(() => duck.received.get(Op.DEBUG) === 3, { timeout: 2000 });
    expect(seen.debug).toMatchObject({ model_sha: 'a616a11a' });
    await sleep(3 * session.timing.statusEveryMs);
    expect(duck.received.get(Op.DEBUG)).toBe(3);
  });

  test('模块交来的 STATUS（控制页 DRIVE 的回复）开机时间倒退了也算重启：轮询暂停着照样重读', async () => {
    const { session, seen, tick } = await connect('usb');
    tick(5000);
    await vi.waitUntil(() => seen.statuses.at(-1)?.now_ms === 5000, { timeout: 2000 });
    const resume = await session.pausePolling();
    session.publishStatus({ ...seen.statuses.at(-1)!, now_ms: 20 });
    await vi.waitUntil(() => seen.infos === 2, { timeout: 2000 });
    expect(seen.log).toEqual(['info', 'rebooted', 'info']);
    resume();
  });

  test('重启以后 INFO 没读到（超时）：下一份 STATUS 再试，不再说一次重启', async () => {
    let now = 0;
    const duck = new FakeDuck({ port: 'ble', latency: 'instant', clock: () => now, handlers: [] });
    let dropInfo = 0;
    const transport: Transport = {
      port: duck.port,
      simulated: true,
      name: duck.name,
      start: (events) => duck.start(events),
      // 请求的第 4 个字节是命令号：扣下这一条 INFO，板子收不到、不回答
      write: (bytes) => (bytes[3] === Op.INFO && dropInfo-- > 0 ? Promise.resolve() : duck.write(bytes)),
      close: () => duck.close(),
    };
    const log: string[] = [];
    let lastNowMs = -1;
    const session = new DuckSession(transport, {
      status: (s) => (lastNowMs = s.now_ms),
      calibration: () => {},
      rc: () => {},
      info: () => log.push('info'),
      debug: () => {},
      health: () => {},
      rebooted: () => log.push('rebooted'),
      closed: () => {},
    });
    sessions.push(session);
    await session.start();
    now = 5000;
    await vi.waitUntil(() => lastNowMs === 5000, { timeout: 2000 });
    dropInfo = 1;
    duck.reboot();
    await vi.waitUntil(() => log.length === 3, { timeout: 6000 });
    expect(log).toEqual(['info', 'rebooted', 'info']);
    expect(duck.received.get(Op.INFO)).toBe(2);
  }, 10000);

  test('拔线：会话报告断开', async () => {
    const { duck, seen } = await connect('usb');
    duck.unplug(new Error('gone'));
    expect(seen.closed).toBe(true);
  });
});
