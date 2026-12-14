import { BridgeClient } from '../../../src/link/bridgeClient';
import { Op, type Opcode } from '../../../src/protocol/commands';
import { createCalibrationSim } from '../../../src/modules/calibration/sim';
import { FakeHd1910m, FakeServoBus } from '../../../src/modules/servoSetup/sim';
import { FakeDuck } from '../../../src/sim/fakeDuck';
import type { Link } from './board';

/** 演示的实操使用地面站的模拟板，插拔舵机只改变模拟总线。 */
export class DemoLink implements Link {
  private readonly bus = new FakeServoBus({ servos: [] });
  private readonly board = new FakeDuck({ port: 'usb', latency: 'instant', handlers: [...this.bus.handlers(), ...createCalibrationSim()] });
  private readonly client = new BridgeClient((bytes) => this.board.write(bytes), 400);

  constructor() {
    void this.board.start({ data: (bytes) => this.client.feed(bytes), closed: () => this.client.close() });
  }

  request(opcode: Opcode, payload?: Uint8Array): Promise<Uint8Array> {
    return this.client.request(opcode, payload);
  }

  stop(): Promise<Uint8Array> {
    return this.client.request(Op.DISARM, undefined, { urgent: true });
  }

  close(): Promise<void> { return this.board.close(); }
  clearBus(): void { this.bus.replace([]); }
  setBus(ids: number[]): void { this.bus.replace(ids.map((id) => ({ id, raw: 2048 }))); }
  plugFactoryServo(): void { this.bus.servos.push(new FakeHd1910m({ id: 1, raw: 2048 })); }
}
