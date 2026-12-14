// 开发文档「通信协议」一章的图、例子和几张表（hostProtocol.ts）写的编号，拿固件的对照数据（duck-onboard-vectors.json，
// 由 duck-onboard 的 tools/gen_web_vectors.py 从 include/bridge.h、walker.h 和固件的打包读出来）核对：固件改了，这一章跟着改。
// 正文（protocolRef.ts）的在 protocolRef.test.ts。

import { expect, test } from 'vitest';
import {
  commandRows, driveRows, driveSteps, failureExample, frameExample, frameExamples, frameFields, kindRows, lineFacts, ownerRows, portRows,
  protocolCopy, pythonExample, stateRows, stopRows,
} from '../../src/modules/developerDocs/hostProtocol';
import { encodeDrive } from '../../src/modules/drive/protocol';
import { Op, whyName } from '../../src/protocol/commands';
import { crc16, encodeFrame } from '../../src/protocol/frame';
import { fixture } from '../helpers';

const onboard = fixture<{
  commands: { opcode: number; name: string }[];
  states: { state: number; name: string }[];
  stops: { stop: number; name: string }[];
  kinds: { status: number; name: string }[];
  reasons: { why: number; name: string; status: number }[];
}>('duck-onboard-vectors.json');

test('命令表：固件的每一条命令都在，号和名字一样', () => {
  expect(commandRows.map(([n, name]) => ({ opcode: n, name }))).toEqual(onboard.commands);
});

test('状态、停止原因：固件的每一个编号都写了', () => {
  expect(stateRows.map(([n]) => n)).toEqual(onboard.states.map((s) => s.state));
  expect(stopRows.map(([n]) => n)).toEqual(onboard.stops.map((s) => s.stop));
});

test('类别是固件的五种失败；例子里的原因是固件的，号和名字一样', () => {
  expect(kindRows.map(([n]) => n)).toEqual(onboard.kinds.filter((k) => k.name !== 'OK').map((k) => k.status));
  const firmware = new Map(onboard.reasons.map((r) => [r.why, r.name]));
  expect(whyName(failureExample[1])).toBe(firmware.get(failureExample[1]));
  expect(ownerRows.map(([n]) => n)).toEqual([0, 1, 2, 3, 4, 5]);
});

test('页面上的字不叫人去看仓库里的代码', () => {
  const visible = JSON.stringify([
    protocolCopy, commandRows, stateRows, ownerRows, stopRows, driveRows, driveSteps, kindRows, portRows, lineFacts,
    frameFields.map((f) => f.label), frameExamples.map((e) => e.label),
  ]);
  expect(visible).not.toMatch(/duck-onboard|oxduck|\.py\b|\.md\b|\.ts\b|\.c\b|src\/|tools\/|docs\//);
});

test('DRIVE 的例子和配置器编的请求一样；表里是 5 个字节', () => {
  const drive = frameExamples.find((e) => e.opcode === Op.DRIVE)!;
  expect(Uint8Array.from(drive.data)).toEqual(encodeDrive({ on: true, mouth: false, action: 0, forward: 0.5, left: 0, turn: 0 }));
  expect(driveRows.map(([offset]) => offset)).toEqual([0, 1, 2, 3, 4]);
});

test('一帧的字节条：各段连起来就是整帧，没有漏的、重的；失败回复的图和 DRIVE 回复的例子一样', () => {
  const frame = encodeFrame(frameExample.opcode, frameExample.seq);
  const covered = frameFields.flatMap(({ at }) => (at ? Array.from(frame.subarray(...at)) : []));
  expect(covered).toEqual(Array.from(frame));
  const reply = frameExamples.find((e) => e.opcode === (Op.DRIVE | 0x80))!;
  expect([...failureExample]).toEqual([...reply.data]);
});

test('帧的例子：STATUS 请求和固件文档里的字节一样；CRC 的自检值对', () => {
  expect(Array.from(encodeFrame(Op.STATUS, 1))).toEqual([0x4f, 0x58, 0x01, 0x02, 0x01, 0x00, 0x00, 0x00, 0x81, 0x10]);
  expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
});

test('Python 示例：两种语言除了注释和打印的字，代码一样', () => {
  const code = (en: boolean) => pythonExample(en).split('\n').map((line) => line.replace(/#.*$|'[^']*'|"""[^"]*"""/g, ''));
  expect(code(true)).toEqual(code(false));
  expect(pythonExample(true)).not.toMatch(/[一-鿿]/);
});
