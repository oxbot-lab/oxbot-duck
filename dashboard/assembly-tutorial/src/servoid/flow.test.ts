import { describe, expect, it } from 'vitest';
import { DemoLink } from './demo';
import { ServoBus, ServoSetup, SetupError } from '../../../src/modules/servoSetup/flow';

describe('servo ID tool: one servo at a time along a chain', () => {
  it('gives each newly plugged servo the next ID while earlier ones stay on the bus', async () => {
    const link = new DemoLink();
    const setup = new ServoSetup(new ServoBus(link), { sleep: async () => {} });
    for (const id of [10, 11, 12]) {
      link.plugFactoryServo();
      const found = await setup.scan();
      expect(found.filter((x) => ![10, 11, 12].includes(x))).toEqual([1]);
      expect((await setup.changeId(1, id)).id).toBe(id);
    }
    expect(await setup.scan()).toEqual([10, 11, 12]);
  });

  it('refuses an ID that is already taken', async () => {
    const link = new DemoLink();
    const setup = new ServoSetup(new ServoBus(link), { sleep: async () => {} });
    link.plugFactoryServo();
    await setup.changeId(1, 10);
    link.plugFactoryServo();
    await expect(setup.changeId(1, 10)).rejects.toBeInstanceOf(SetupError);
  });
});
