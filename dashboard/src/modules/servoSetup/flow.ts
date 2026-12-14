// 经 AIO45 的 USB 读写舵机：一次 EXCHANGE 一个飞特包；写之前 ARM 开写权限，写完 DISARM。
//
// 固件的规矩（duck-onboard src/bridge.c）：写权限 2 秒，每次写成功续上；开着写权限时任何一次失败
// （包括读一个不在的 ID 超时）都会收回权限、给全部舵机松力。所以流程里开着写权限时只做必须的写，
// 判断"这个 ID 有没有舵机"、读回核对都放在没开写权限的时候。

import type { DuckConnection } from '../../services';
import { Op, Why } from '../../protocol/commands';
import { failedWith, ProtocolError } from '../../protocol/errors';
import { armRequest, exchangeRequest, parseServoReplies, Reg, servoRequest } from '../../protocol/servoBus';
import type { ServoDetails } from './protocol';
import {
  AFTER_ID_WRITE_MS,
  CENTER,
  CENTER_TOLERANCE,
  decodeOffset,
  decodePosition,
  DUCK_IDS,
  DUCK_SAMPLE_PERIOD_MS,
  DUCK_SAMPLES,
  duckBusMismatch,
  isSupported,
  offsetBytes,
  offsetForCenter,
  READ_TIMEOUT_MS,
  SCAN_IDS,
  SCAN_TIMEOUT_MS,
  settle,
  STILL_COUNTS,
} from './protocol';

export type SetupProblem =
  | 'gone'
  | 'unsupported'
  | 'badPosition'
  | 'idTaken'
  | 'sameId'
  | 'idUnchanged'
  | 'oldStillAnswers'
  | 'lockFailed'
  | 'verifyFailed'
  | 'servoError'
  | 'notDuck'
  | 'moved'
  | 'badPositions'
  | 'duckVerifyFailed';

export class SetupError extends Error {
  constructor(
    readonly problem: SetupProblem,
    readonly vars: Record<string, string | number> = {},
  ) {
    super(problem);
    this.name = 'SetupError';
  }
}

type Link = Pick<DuckConnection, 'request' | 'stop'>;

export class ServoBus {
  constructor(private readonly link: Link) {}

  /** 读寄存器；舵机没回答（FAILED / SERVO_SILENT）返回 null */
  async read(id: number, address: number, length: number, timeoutMs = READ_TIMEOUT_MS): Promise<Uint8Array | null> {
    let data: Uint8Array;
    try {
      data = await this.exchange(servoRequest.read(id, address, length), true, timeoutMs);
    } catch (error) {
      if (failedWith(error, Why.SERVO_SILENT)) {
        return null;
      }
      throw error;
    }
    const reply = this.single(id, data);
    if (reply.length !== length) {
      throw new ProtocolError(`servo ${id} returned ${reply.length} bytes, expected ${length}`);
    }
    return reply;
  }

  async write(id: number, address: number, value: number[], expectReply = true): Promise<void> {
    const data = await this.exchange(servoRequest.write(id, address, value), expectReply, READ_TIMEOUT_MS);
    if (expectReply) {
      this.single(id, data);
    }
  }

  async arm(): Promise<void> {
    await this.link.request(Op.ARM, armRequest());
  }

  /** 收回写权限（板子同时给全部舵机发一次关扭矩，舵机本来就没上力） */
  async disarm(): Promise<void> {
    await this.link.stop();
  }

  private exchange(packet: Uint8Array, expectReply: boolean, timeoutMs: number): Promise<Uint8Array> {
    return this.link.request(Op.EXCHANGE, exchangeRequest(packet, { expectReply, timeoutMs }), { extraMs: timeoutMs });
  }

  private single(id: number, data: Uint8Array): Uint8Array {
    const replies = parseServoReplies(data);
    if (replies.length !== 1 || replies[0]!.id !== id) {
      throw new ProtocolError(`expected one status packet from servo ${id}`);
    }
    if (replies[0]!.instruction !== 0) {
      throw new SetupError('servoError', { id, code: `0x${replies[0]!.instruction.toString(16).padStart(2, '0')}` });
    }
    return replies[0]!.params;
  }
}

export interface DuckCenterRow {
  id: number;
  /** 回中前的偏移，和采样的中位数 */
  before: { offset: number; position: number };
  after: ServoDetails;
  /** 写完读回离 CENTER 不超过 STILL_COUNTS（装配教程看这个，没稳住就不往下采样） */
  settled: boolean;
}

export interface SetupOptions {
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ServoSetup {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    readonly bus: ServoBus,
    options: SetupOptions = {},
  ) {
    this.sleep = options.sleep ?? realSleep;
  }

  /** 挨个读 ID 0–253 的第 5 格，返回有回答的 ID */
  async scan(onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<number[]> {
    const found: number[] = [];
    for (const [i, id] of SCAN_IDS.entries()) {
      signal?.throwIfAborted();
      if (await this.bus.read(id, Reg.ID, 1, SCAN_TIMEOUT_MS)) {
        found.push(id);
      }
      onProgress?.(i + 1, SCAN_IDS.length);
    }
    return found;
  }

  /** 读出一颗舵机的型号、偏移、扭矩、锁、位置；不回答就是 gone */
  async inspect(id: number): Promise<ServoDetails> {
    const read = async (address: number, length: number) => {
      const bytes = await this.bus.read(id, address, length);
      if (!bytes) {
        throw new SetupError('gone', { id });
      }
      return bytes;
    };
    const identity = await read(0, 7);
    const offset = await read(Reg.OFFSET, 2);
    const torque = await read(Reg.TORQUE, 1);
    const lock = await read(Reg.LOCK, 1);
    const position = await read(Reg.POSITION, 2);
    const power = await read(62, 2);
    return {
      id,
      identity: [...identity],
      supported: isSupported(identity),
      offset: decodeOffset(offset),
      torque: torque[0]!,
      lock: lock[0]!,
      position: decodePosition(position),
      voltage: power[0]! / 10,
      temperature: power[1]!,
    };
  }

  /**
   * 回中：不转舵机，改位置偏移让当前读数变成 CENTER。
   */
  async center(id: number): Promise<ServoDetails> {
    const before = await this.checked(id);
    if (before.position === null) {
      throw new SetupError('badPosition', { id });
    }
    const target = offsetForCenter(before.position, before.offset);
    await this.writeOffsets(new Map([[id, target]]));
    const after = await this.inspect(id);
    if (after.offset !== target || after.position === null || Math.abs(after.position - CENTER) > CENTER_TOLERANCE) {
      throw new SetupError('verifyFailed', { offset: after.offset, target, position: after.position ?? '?' });
    }
    return after;
  }

  /**
   * 全身回中（标定页和装配教程设零点时用）：舵机口上正好是机器鸭的 15 颗时，把每颗现在的位置都写成 CENTER，舵机不转。
   * 先照板上关节标定采样，有一颗在动、读数不在 0–4095 就一颗都不写；都好才开一次写权限写完 15 颗。
   */
  async centerDuck(found: readonly number[], onProgress?: (done: number, total: number) => void): Promise<DuckCenterRow[]> {
    const { missing, extra } = duckBusMismatch(found);
    if (missing.length || extra.length) {
      throw new SetupError('notDuck', { missing: missing.join(', ') || '—', extra: extra.join(', ') || '—' });
    }
    const offsets = new Map<number, number>();
    for (const id of DUCK_IDS) {
      offsets.set(id, (await this.checked(id)).offset);
    }
    const readings = new Map<number, number[]>(DUCK_IDS.map((id) => [id, []]));
    const unreadable = new Set<number>();
    for (let n = 0; n < DUCK_SAMPLES; n += 1) {
      if (n > 0) {
        await this.sleep(DUCK_SAMPLE_PERIOD_MS);
      }
      for (const id of DUCK_IDS) {
        const bytes = await this.bus.read(id, Reg.POSITION, 2);
        if (!bytes) {
          throw new SetupError('gone', { id });
        }
        const position = decodePosition(bytes);
        if (position === null) {
          unreadable.add(id);
        } else {
          readings.get(id)!.push(position);
        }
      }
      onProgress?.(n + 1, DUCK_SAMPLES);
    }
    if (unreadable.size) {
      throw new SetupError('badPositions', { ids: [...unreadable].join(', ') });
    }
    const settled = new Map(DUCK_IDS.map((id) => [id, settle(readings.get(id)!)]));
    const moving = DUCK_IDS.filter((id) => settled.get(id)!.spread > STILL_COUNTS);
    if (moving.length) {
      throw new SetupError('moved', { ids: moving.join(', ') });
    }
    const targets = new Map(DUCK_IDS.map((id) => [id, offsetForCenter(settled.get(id)!.median, offsets.get(id)!)]));
    const after = await this.writeOffsetsChecked(targets);
    return DUCK_IDS.map((id, i) => ({
      id,
      before: { offset: offsets.get(id)!, position: settled.get(id)!.median },
      after: after[i]!,
      settled: after[i]!.position !== null && Math.abs(after[i]!.position! - CENTER) <= STILL_COUNTS,
    }));
  }

  /** 改 ID：新 ID 先确认没人回答；写 ID 不等回复（舵机可能用新 ID 回，固件只认旧的） */
  async changeId(from: number, to: number): Promise<ServoDetails> {
    if (to === from) {
      throw new SetupError('sameId', { id: from });
    }
    await this.checked(from);
    if (await this.bus.read(to, Reg.ID, 1)) {
      throw new SetupError('idTaken', { id: to });
    }
    await this.relockOnFailure([from, to], () =>
      this.armed(async () => {
        await this.bus.write(from, Reg.TORQUE, [0]);
        await this.bus.write(from, Reg.LOCK, [0]);
        await this.bus.write(from, Reg.ID, [to], false);
      }),
    );
    await this.sleep(AFTER_ID_WRITE_MS);
    const now = await this.bus.read(to, Reg.ID, 1);
    if (!now) {
      if (await this.bus.read(from, Reg.ID, 1)) {
        await this.ensureLocked(from);
        throw new SetupError('idUnchanged', { id: from });
      }
      throw new SetupError('gone', { id: to });
    }
    if (now[0] !== to) {
      throw new SetupError('verifyFailed', { id: to });
    }
    if (await this.bus.read(from, Reg.ID, 1)) {
      throw new SetupError('oldStillAnswers', { id: from });
    }
    await this.ensureLocked(to);
    return this.inspect(to);
  }

  /** 开一次写权限把每颗的偏移写进去，再逐颗确认锁上 */
  private async writeOffsets(targets: ReadonlyMap<number, number>): Promise<void> {
    const ids = [...targets.keys()];
    await this.relockOnFailure(ids, () =>
      this.armed(async () => {
        for (const [id, target] of targets) {
          await this.bus.write(id, Reg.TORQUE, [0]);
          await this.bus.write(id, Reg.LOCK, [0]);
          await this.bus.write(id, Reg.OFFSET, offsetBytes(target));
          await this.bus.write(id, Reg.LOCK, [1]);
        }
      }),
    );
    for (const id of ids) {
      await this.ensureLocked(id);
    }
  }

  private async writeOffsetsChecked(targets: ReadonlyMap<number, number>): Promise<ServoDetails[]> {
    await this.writeOffsets(targets);
    const after: ServoDetails[] = [];
    for (const [id, target] of targets) {
      const details = await this.inspect(id);
      if (details.offset !== target) {
        throw new SetupError('duckVerifyFailed', { id, offset: details.offset, target });
      }
      after.push(details);
    }
    return after;
  }

  private async checked(id: number): Promise<ServoDetails> {
    const details = await this.inspect(id);
    if (!details.supported) {
      throw new SetupError('unsupported', { id, identity: details.identity.join(' ') });
    }
    return details;
  }

  /** 开写权限做完 work，不管成没成都收回 */
  private async armed(work: () => Promise<void>): Promise<void> {
    await this.bus.arm();
    try {
      await work();
    } finally {
      await this.bus.disarm().catch(() => {});
    }
  }

  /** 写到一半失败：固件已经收回写权限，舵机可能停在解锁的状态，尽量再锁上，然后照样报原来的错 */
  private async relockOnFailure(ids: number[], work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      for (const id of ids) {
        if (await this.bus.read(id, Reg.LOCK, 1).catch(() => null)) {
          await this.ensureLocked(id).catch(() => {});
        }
      }
      throw error;
    }
  }

  /** 锁没上就再上一次 */
  private async ensureLocked(id: number): Promise<void> {
    const lock = await this.bus.read(id, Reg.LOCK, 1);
    if (lock?.[0] === 1) {
      return;
    }
    if (lock) {
      await this.armed(() => this.bus.write(id, Reg.LOCK, [1]));
    }
    const again = await this.bus.read(id, Reg.LOCK, 1);
    if (again?.[0] !== 1) {
      throw new SetupError('lockFailed', { id });
    }
  }
}
