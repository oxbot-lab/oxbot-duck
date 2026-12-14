// 命令号、走路状态、停止原因和固件的一样。duck-onboard-vectors.json 的 commands、states、stops
// 是 duck-onboard tools/gen_web_vectors.py 从 include/bridge.h、include/walker.h 读出来的；duck-onboard 的 status_check
// 拿同样两个头文件核对它的 Python 工具。

import { expect, test } from 'vitest';
import { MODULES } from '../../src/app/pages';
import { en } from '../../src/i18n/en';
import { zh } from '../../src/i18n/zh';
import { NEVER_SENT, Op } from '../../src/protocol/commands';
import { CUE_MOMENTS, sameCues } from '../../src/protocol/motionCues';
import { LIBRARY_CUES } from '../../src/modules/models/library';
import { CALL_KINDS } from '../../src/modules/sound/tracks';
import { strings as soundStrings } from '../../src/modules/sound/strings';
import catalog from '../../src/modules/sound/factory-v1.json';
import { DuckState, LIMP_STATES } from '../../src/protocol/status';
import { fixture } from '../helpers';

const onboard = fixture<{
  commands: { opcode: number; name: string }[];
  states: { state: number; name: string }[];
  stops: { stop: number; name: string }[];
  cueMoments: { moment: number; name: string }[];
  soundCalls: number[];
}>('duck-onboard-vectors.json');

test('命令号：配置器 Op 里的每一条都是固件的那个号，不发的 KEEPALIVE 也对；固件的 1–21 没有洞', () => {
  const firmware = new Map(onboard.commands.map((c) => [c.name, c.opcode]));
  expect(onboard.commands.map((c) => c.opcode)).toEqual(onboard.commands.map((_, k) => k + 1));
  for (const [name, opcode] of Object.entries(Op)) {
    expect(firmware.get(name), name).toBe(opcode);
  }
  expect([...NEVER_SENT]).toEqual([firmware.get('KEEPALIVE')]);
  // 这两个永远不变：新网页认得出任何一版固件、能让它进 DFU
  expect([firmware.get('INFO'), firmware.get('BOOTLOADER')]).toEqual([1, 12]);
});

/** 配置器自己的两处叫法（protocol/status.ts） */
const OUR_NAME: Record<string, string> = { IDLE: 'LIMP', WAIT_OFF: 'STOPPED' };

test('走路状态：和固件一个不多一个不少，名字对得上；松力的是开机、待命、已停止', () => {
  expect(Object.keys(DuckState)).toHaveLength(onboard.states.length);
  for (const { state, name } of onboard.states) {
    expect(DuckState[(OUR_NAME[name] ?? name) as keyof typeof DuckState], name).toBe(state);
  }
  expect([...LIMP_STATES].sort((a, b) => a - b)).toEqual([DuckState.BOOT, DuckState.LIMP, DuckState.STOPPED]);
});

/** 一张词条表里 prefix.<数字> 的键 */
const numbered = (table: Record<string, string>, prefix: string) =>
  Object.keys(table)
    .filter((k) => new RegExp(`^${prefix}\\.\\d+$`).test(k))
    .sort();
const keys = (prefix: string, numbers: number[]) => numbers.map((n) => `${prefix}.${n}`).sort();

test('每个状态、每个停止原因、每个状态的提示都有中英文的话，也没有固件里没有的编号', () => {
  const states = onboard.states.map((s) => s.state);
  const stops = onboard.stops.map((s) => s.stop);
  const overview = MODULES.find((m) => m.id === 'overview')!.strings;
  const common: Record<string, string>[] = [zh, en];
  for (const table of common) {
    expect(numbered(table, 'state')).toEqual(keys('state', states));
    expect(numbered(table, 'stop')).toEqual(keys('stop', stops));
  }
  for (const table of [overview.zh, overview.en] as Record<string, string>[]) {
    expect(numbered(table, 'hint')).toEqual(keys('hint', states));
  }
});

test('动作配音：时刻的编号和固件的一样；能选的叫声和固件认的一样；每样都有中英文的名字', () => {
  // motion_cue_moment_t：START、MOUTH_CLOSED、DONE、HOLD_ON、HOLD_OFF
  const ours: Record<string, string> = { START: 'start', MOUTH_CLOSED: 'mouth', DONE: 'done', HOLD_ON: 'hold', HOLD_OFF: 'release' };
  expect(onboard.cueMoments.map((m) => ours[m.name])).toEqual([...CUE_MOMENTS]);
  expect(onboard.cueMoments.map((m) => m.moment)).toEqual(CUE_MOMENTS.map((_, i) => i));
  // factory_audio_ids.h 的 sound_call_bits：下拉框里列的叫声就是固件收的那些（提示语音不在里面）
  const calls = CALL_KINDS.flatMap((k) => k.calls.map((t) => t.track)).sort((a, b) => a - b);
  expect(calls).toEqual(onboard.soundCalls);
  expect(calls).not.toContain(1);
  expect(CALL_KINDS.map((k) => k.kind)).toEqual(catalog.kinds);
  expect(CALL_KINDS.every((k) => k.calls.length > 0)).toBe(true);
  for (const table of [soundStrings.zh, soundStrings.en] as Record<string, string>[]) {
    for (const name of catalog.kinds) {
      expect(table[`kind.${name}`], name).toBeTruthy();
    }
    for (const moment of CUE_MOMENTS) {
      expect(table[`cues.moment.${moment}`], moment).toBeTruthy();
    }
  }
});

test('模型库推荐的配音：2026-11 的五个动作采用预设混搭，逐段和音库清单的 mixes 一样；都是能选的叫声、每个时刻最多三段', () => {
  const mix = (name: string) => catalog.mixes.find((m) => m.name === name)!.tracks;
  const presets = {
    pick: { start: mix('pickStart'), mouth: mix('pick'), done: mix('pickEnd'), hold: [], release: [] },
    roll: { start: mix('roll'), mouth: [], done: [], hold: [], release: [] },
    getup: { start: [], mouth: [], done: mix('getup'), hold: [], release: [] },
    sit: { start: [], mouth: [], done: [], hold: mix('sit'), release: mix('sitUp') },
    expressive: { start: mix('expressive'), mouth: [], done: [], hold: [], release: [] },
  } as const;
  for (const [action, cues] of Object.entries(presets)) {
    expect(sameCues(LIBRARY_CUES[action as keyof typeof presets], cues), action).toBe(true);
  }
  for (const cues of Object.values(LIBRARY_CUES)) {
    for (const moment of CUE_MOMENTS) {
      expect(cues[moment].length).toBeLessThanOrEqual(3);
      expect(new Set(cues[moment]).size).toBe(cues[moment].length);
      expect(cues[moment].every((t) => onboard.soundCalls.includes(t))).toBe(true);
    }
  }
});
