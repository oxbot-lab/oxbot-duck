import { describe, expect, test } from 'vitest';
import { NEVER_SENT, Op } from '../../src/protocol/commands';

describe('请求', () => {
  // EXCHANGE、ARM 在表里，但舵机包只能用 servoBus 编（test/modules/servoSetup.test.ts 检查编不出让舵机用力的写）
  test('配置器的命令表里没有 KEEPALIVE', () => {
    const sendable = new Set<number>(Object.values(Op));
    for (const opcode of NEVER_SENT) {
      expect(sendable.has(opcode), `opcode ${opcode}`).toBe(false);
    }
  });
});
