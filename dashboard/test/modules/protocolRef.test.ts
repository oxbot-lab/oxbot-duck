// 开发文档「通信协议」一章的正文（protocolRef.ts）写的命令号、版本、偏移、回复长度和原因，拿固件的对照数据（duck-onboard-vectors.json，由 duck-onboard 的
// tools/gen_web_vectors.py 从 include/bridge.h 和固件的打包读出来）核对：固件改了，这一章跟着改。
// 偏移表核对每一行首尾相接、加起来正好是回复的长度；英文里没有漏翻的中文；页面上不叫人去看仓库里的东西。

import { expect, test } from 'vitest';
import { commands, parts, reasonText, type Block, type Cell, type Figure } from '../../src/modules/developerDocs/protocolRef';
import { replyName, replyOf, whyName } from '../../src/protocol/commands';
import { bytesOf, fixture, type Vector } from '../helpers';

const onboard = fixture<{
  commands: { opcode: number; name: string }[];
  reasons: { why: number; name: string; status: number }[];
  info: Vector[];
  status: Vector[];
  debug: Vector[];
  rc: Vector[];
  switches: Vector[];
  aux_port: Vector[];
  model_info: Vector[];
  drive: Vector[];
  cues: Vector[];
  joint_table: Vector[];
}>('duck-onboard-vectors.json');

const command = (op: number) => commands.find((c) => c.op === op)!;
const everyBlock: readonly Block[] = [...parts.flatMap((p) => p.blocks), ...commands.flatMap((c) => c.blocks)];
const fieldTables = (blocks: readonly Block[]) => blocks.flatMap((b) => ('fields' in b ? [b] : []));

/** 类型占几个字节：`u8`、`3 × f32`、`16 B`、`15 × 8 B`；长度不固定的（`N B`、`≥ 6 B`）是 null */
function width(type: string): number | null {
  const size: Record<string, number> = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, f32: 4, f64: 8 };
  const m = /^(?:(\d+) × )?(?:(u8|i8|u16|i16|u32|f32|f64)|(\d+) B)$/.exec(type);
  if (!m) return null;
  return Number(m[1] ?? 1) * (m[2] ? size[m[2]]! : Number(m[3]));
}

test('每条命令一节，命令号和固件的一样、按顺序', () => {
  expect(commands.map((c) => c.op)).toEqual(onboard.commands.map((c) => c.opcode));
});

test('每条命令的版本就是固件 INFO 命令表里它那一格', () => {
  const info = bytesOf(onboard.info[0]!);
  const table = info.subarray(info[1]!, info[1]! + info[2]!);
  expect(table.length).toBe(commands.length + 1);
  for (const c of commands) {
    expect(c.version, String(c.op)).toBe(table[c.op]);
  }
});

test('回复开头写的版本和这条命令的版本一样（DRIVE 回的是 STATUS）', () => {
  for (const c of commands) {
    const first = fieldTables(c.blocks).map((t) => t.fields[0]!).find(([offset, type, zh]) => offset === 0 && type === 'u8' && zh.startsWith('版本'));
    if (!first) continue;
    const shown = Number(/\d+/.exec(first[2])![0]);
    expect(shown, String(c.op)).toBe(c.op === 19 ? command(2).version : c.version);
  }
});

test('固定长度的回复和固件回的一样长', () => {
  // INFO 只比第一条：最后一条是以后的固件（头变长、表多一格），给"回复比认识的长"用
  const vectors: [number, Vector[]][] = [
    [1, onboard.info.slice(0, 1)], [2, onboard.status], [3, onboard.debug], [6, onboard.rc], [10, onboard.switches],
    [15, onboard.model_info], [19, onboard.drive],
  ];
  for (const [op, list] of vectors) {
    for (const v of list) {
      expect(bytesOf(v).length, String(op)).toBe(command(op).reply);
    }
  }
  // AUX_PORT 是 13 字节加 B 个波特率：现在的固件 B 是 6；有一条是 B = 2 的，给"按偏移 12 读"用
  for (const v of onboard.aux_port) {
    const bytes = bytesOf(v);
    expect(bytes.length).toBe(13 + 4 * bytes[12]!);
  }
  expect(onboard.aux_port.filter((v) => bytesOf(v)[12] === 6).map((v) => bytesOf(v).length)).toContain(command(11).reply);
  // CALIBRATE 的"读 0"：头加一块标定；SOUND 保存、读动作配音的 226 字节
  const [head, block] = fieldTables(command(16).blocks).map((t) => t.size);
  expect(head! + block!).toBe(bytesOf(onboard.joint_table[0]!).length);
  const sound = command(21).blocks.flatMap((b) => ('table' in b ? b.rows : [])).map((row) => row[0]);
  expect(sound).toContain(bytesOf(onboard.cues[0]!).length);
});

test('INFO 的版本、命令表的位置和格数，和固件回的一样', () => {
  const info = bytesOf(onboard.info[0]!);
  const [version, head, count] = fieldTables(command(1).blocks)[0]!.fields;
  expect(version![2]).toBe(`版本，${info[0]}`);
  expect(head![2]).toContain(`现在 ${info[1]}`);
  expect(count![2]).toContain(`现在 ${info[2]}`);
  expect(info[2]).toBe(onboard.commands.length + 1);
});

test('STATUS 的偏移：在固件打包的回复上按这些偏移读，和 Python 解出来的一样', () => {
  const at = new Map(fieldTables(command(2).blocks)[0]!.fields.map(([offset, type]) => [offset, type]));
  for (const v of onboard.status) {
    const bytes = bytesOf(v);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const d = v.decoded as Record<string, number | number[] | boolean>;
    const f32 = (offset: number, n: number) => Array.from({ length: n }, (_, k) => view.getFloat32(offset + 4 * k, true));
    expect([at.get(1), bytes[1]]).toEqual(['u8', d.state]);
    expect([at.get(2), bytes[2]]).toEqual(['u8', d.last_stop]);
    expect([at.get(3), !!(bytes[3]! & 1), !!(bytes[3]! & 2), !!(bytes[3]! & 4), !!(bytes[3]! & 8)]).toEqual(['u8', d.ready, d.rc_valid, d.switch_on, d.imu_valid]);
    expect([at.get(4), bytes[4]]).toEqual(['u8', d.bus_user]);
    expect([at.get(5), bytes[5]]).toEqual(['u8', d.action_slot]);
    expect([at.get(14), Array.from({ length: 15 }, (_, k) => view.getInt16(14 + 2 * k, true))]).toEqual(['15 × i16', d.position]);
    expect([at.get(44), view.getUint32(44, true)]).toEqual(['u32', d.now_ms]);
    expect([at.get(60), f32(60, 3)]).toEqual(['3 × f32', d.cmd]);
    expect([at.get(72), view.getFloat32(72, true)]).toEqual(['f32', d.mouth_deg]);
    expect([at.get(76), f32(76, 3)]).toEqual(['3 × f32', d.grav]);
    expect([at.get(88), f32(88, 3)]).toEqual(['3 × f32', d.gyro_rad]);
  }
});

test('每张图正文里放一处；一打开就展开的是让 Oxbot Duck 走起来的四条', () => {
  const placed = everyBlock.flatMap((b) => ('figure' in b ? [b.figure] : []));
  const all: Figure[] = ['wiring', 'turns', 'frame', 'reply', 'joints', 'drive'];
  expect([...placed].sort()).toEqual([...all].sort());
  expect(commands.filter((c) => c.open).map((c) => c.op)).toEqual([1, 2, 13, 19]);
});

test('偏移表：每一行接着上一行，加起来正好是写的长度', () => {
  const sized = fieldTables(everyBlock).filter((t) => t.size !== undefined);
  expect(sized.length).toBeGreaterThan(14);
  for (const { fields, size } of sized) {
    let at = 0;
    for (const [offset, type, zh] of fields) {
      expect(offset, zh).toBe(at);
      const w = width(type);
      expect(w, `${offset} ${type}`).not.toBeNull();
      at += w!;
    }
    expect(at, fields[0]![2]).toBe(size);
  }
  // 有固定长度回复的命令，它的偏移表里有一张正好是这么长。DRIVE 的回复是 STATUS，SERVO_INFO 按第 k 个舵机写偏移
  for (const c of commands.filter((c) => c.reply !== undefined && c.op !== 19 && c.op !== 7)) {
    expect(fieldTables(c.blocks).map((t) => t.size), String(c.op)).toContain(c.reply);
  }
});

test('原因表：固件的每个原因都在，号、名字、类别一样', () => {
  expect(reasonText.map(([why]) => why)).toEqual(onboard.reasons.map((r) => r.why));
  for (const r of onboard.reasons) {
    expect(whyName(r.why)).toBe(r.name);
    expect(replyOf(r.why), r.name).toBe(r.status);
  }
  const table = parts.flatMap((p) => p.blocks).find((b) => 'table' in b && b.rows.length === reasonText.length);
  expect(table && 'table' in table && table.rows.map((row) => row.slice(0, 3))).toEqual(
    onboard.reasons.map((r) => [r.why, r.name, replyName(r.status)]),
  );
});

/** 这一章所有的字：[中文, 英文] 一对一对 */
function pairs(): (readonly [string, string])[] {
  const out: (readonly [string, string])[] = [];
  const cell = (c: Cell) => { if (typeof c === 'object') out.push(c); };
  for (const p of parts) out.push(p.title);
  for (const b of everyBlock) {
    if ('p' in b) out.push(b.p);
    else if ('h3' in b) out.push(b.h3);
    else if ('ul' in b) out.push(...b.ul);
    else if ('ol' in b) out.push(...b.ol);
    else if ('table' in b) { b.table.forEach(cell); b.rows.forEach((row) => row.forEach(cell)); }
    else if ('fields' in b) out.push(...b.fields.map(([, , zh, en]) => [zh, en] as const));
  }
  return out;
}

test('两种语言都写了，英文里没有漏翻的中文', () => {
  const all = pairs();
  expect(all.length).toBeGreaterThan(300);
  for (const [zh, en] of all) {
    expect(en, zh).not.toMatch(/[　-〿一-鿿＀-￯]/);
    if (zh !== '') expect(en, zh).not.toBe('');
  }
});

test('页面上只写协议本身，不叫人去看仓库里的东西', () => {
  const visible = JSON.stringify(pairs());
  expect(visible).not.toMatch(/duck-onboard|oxduck|ADR|\.py\b|\.md\b|\.ts\b|\.c\b|\.h\b|src\/|tools\/|docs\/|include\//);
});
