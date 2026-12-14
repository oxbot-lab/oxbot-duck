// SERVO_INFO captured on an AIO45 with no servos attached; all reads return a bus error.
import { describe, expect, test } from 'vitest';
import { decodeServoInfo } from '../../src/modules/overview/protocol';
import type { Vector } from '../helpers';
import { bytesOf, fixture } from '../helpers';

interface RealBoard {
  servo_info: Vector<Record<string, unknown>[]>[];
}

const real = fixture<RealBoard>('real-board-vectors.json');

describe('真板子的回复：和 duck-onboard 的 Python 工具解得一样', () => {
  test('每种都有', () => {
    expect(Object.keys(real)).toEqual(['servo_info']);
    expect(Object.values(real).map((v) => v.length)).toEqual([1]);
  });

  test('SERVO_INFO', () => {
    expect(decodeServoInfo(bytesOf(real.servo_info[0]!))).toEqual(real.servo_info[0]!.decoded);
  });
});
