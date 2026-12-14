import { BridgeClient } from '../../../src/link/bridgeClient';
import { Op, type Opcode } from '../../../src/protocol/commands';
import { decodeInfo } from '../../../src/protocol/info';
import type { DuckConnection, RequestOptions } from '../../../src/services/connection';
import { PORT_TIMING } from '../../../src/session/session';
import type { Port, Transport } from '../../../src/transport/transport';
import { NotADuckError, requestDuckBluetoothDevice, WebBluetoothTransport } from '../../../src/transport/webBluetooth';
import { grantedDuckSerialPorts, requestDuckSerialPort, WebSerialTransport } from '../../../src/transport/webSerial';

export type Link = Pick<DuckConnection, 'request' | 'stop'>;

export function browserProblem(): 'browser' | 'insecure' | null {
  if (typeof window === 'undefined') return 'browser';
  if (!window.isSecureContext) {
    const desktopChrome = /Chrome|Edg\//.test(navigator.userAgent) && !/Mobile|Android/.test(navigator.userAgent);
    return desktopChrome ? 'insecure' : 'browser';
  }
  return 'serial' in navigator ? null : 'browser';
}

export const usbSupported = (): boolean => browserProblem() === null;

/** 教程的真机连接。USB 和蓝牙握手都从主控读取同一份 INFO，实操步骤走 USB。 */
export class BoardLink implements Link {
  private constructor(
    private readonly transport: Transport,
    private readonly client: BridgeClient,
    readonly serial: string,
  ) {}

  static async open(port: Port, onClosed?: (link: BoardLink) => void): Promise<BoardLink> {
    const transport = port === 'usb'
      ? new WebSerialTransport(await requestDuckSerialPort())
      : new WebBluetoothTransport(await requestDuckBluetoothDevice('filtered'));
    return this.openTransport(transport, onClosed);
  }

  static async openGranted(onClosed: (link: BoardLink) => void): Promise<BoardLink | null> {
    for (const port of await grantedDuckSerialPorts()) {
      try { return await this.openTransport(new WebSerialTransport(port), onClosed); } catch { /* 同一 VID/PID 的其他板或正在使用的口 */ }
    }
    return null;
  }

  private static async openTransport(
    transport: Transport,
    onClosed?: (link: BoardLink) => void,
  ): Promise<BoardLink> {
    const client = new BridgeClient((bytes) => transport.write(bytes), PORT_TIMING[transport.port].timeoutMs);
    let link: BoardLink | undefined;
    try {
      await transport.start({
        data: (chunk) => client.feed(chunk),
        closed: () => {
          client.close();
          if (link) onClosed?.(link);
        },
      });
      const info = decodeInfo(await client.request(Op.INFO));
      link = new BoardLink(transport, client, info.serial);
      return link;
    } catch (error) {
      client.close();
      await transport.close();
      // 已经过了选择框；这里的 NotFoundError 是蓝牙设备缺少透传特征。
      if (transport.port === 'ble' && error instanceof DOMException && error.name === 'NotFoundError') {
        throw new NotADuckError();
      }
      throw error;
    }
  }

  request(opcode: Opcode, payload?: Uint8Array, { extraMs = 0, timeoutMs }: RequestOptions = {}): Promise<Uint8Array> {
    return this.client.request(opcode, payload, { timeoutMs: timeoutMs ?? PORT_TIMING[this.transport.port].timeoutMs + extraMs });
  }

  stop(): Promise<Uint8Array> {
    return this.client.request(Op.DISARM, undefined, { urgent: true });
  }

  async close(): Promise<void> {
    this.client.close();
    await this.transport.close();
  }
}
