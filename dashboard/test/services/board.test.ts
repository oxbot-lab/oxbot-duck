// 独占板子的长任务（src/services/board.ts）：同一时间只做一件，模块之间不互相点名。

import { expect, test } from 'vitest';
import { boardOwner, claimBoard } from '../../src/services/board';

test('拿到了就是它的；别人（还有自己的下一件）拿不到；放开以后谁都能拿', () => {
  const release = claimBoard('firmware');
  expect(release).not.toBeNull();
  expect(boardOwner()).toBe('firmware');
  expect(claimBoard('models')).toBeNull();
  expect(claimBoard('firmware')).toBeNull();
  release!();
  expect(boardOwner()).toBeNull();
  const next = claimBoard('models');
  expect(boardOwner()).toBe('models');
  next!();
});

test('放开调多次只算一次，不会把别人后来拿到的放掉', () => {
  const first = claimBoard('servoSetup')!;
  first();
  const second = claimBoard('calibration')!;
  first();
  expect(boardOwner()).toBe('calibration');
  second();
  expect(boardOwner()).toBeNull();
});
