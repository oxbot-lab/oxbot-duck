// 演示模式里的"USB 总线"：模拟板子收到 BOOTLOADER 以后，这里出现一个模拟的 ROM DFU 引导程序；
// 写完、跳到新固件以后它消失，过一会儿新固件"启动"（store 再连一只模拟板子）。
// 片内 Flash 在这一页里一直记着。
//
// 和真的 WebUSB 一样，第一次要用户点一下"选择 DFU 设备"才算授权；授权在这一页里一直有效。

import type { DfuBus, DfuUsbDevice } from '../transport/dfu';
import { FakeDfuLoader } from './fakeDfuLoader';

/** 新固件启动、重新出现在 USB 上要多久（演示用，编的） */
const BOOT_MS = 1500;

export class DemoUsb implements DfuBus {
  private loader: FakeDfuLoader | null = null;
  private authorized = false;
  private failNext = false;
  /** 模拟板子的片内 Flash：上一次跳走时的样子 */
  private flash: Uint8Array | null = null;

  /** 下一次重启进不了 DFU，直接回到原来的固件（真板上偶尔会这样；演示用 ?demo&dfufail 看页面的提示） */
  failNextEntry(): void {
    this.failNext = true;
  }

  /** 模拟板子重启进了 DFU；onBoot：写完以后新固件启动（进不了 DFU 时，过一会儿原来的固件就启动了） */
  enterDfu(onBoot: () => void): void {
    if (this.failNext) {
      this.failNext = false;
      setTimeout(onBoot, BOOT_MS);
      return;
    }
    const loader = new FakeDfuLoader({
      latency: 'realistic',
      onLeave: () => {
        this.flash = loader.flash.slice();
        this.loader = null;
        setTimeout(onBoot, BOOT_MS);
      },
    });
    if (this.flash) {
      loader.flash.set(this.flash);
    }
    this.loader = loader;
  }

  /** 像 navigator.usb.getDevices()：授权过、插着的 DFU 设备 */
  async granted(): Promise<DfuUsbDevice | null> {
    return this.authorized ? this.loader : null;
  }

  /** 像 navigator.usb.requestDevice()：列表里没有就是用户什么也没选 */
  async request(): Promise<DfuUsbDevice> {
    if (!this.loader) {
      throw new DOMException('No device selected.', 'NotFoundError');
    }
    this.authorized = true;
    return this.loader;
  }
}
