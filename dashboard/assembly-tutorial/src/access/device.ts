import { ProtocolError } from '../../../src/protocol/errors';
import { isBlankSerial } from '../../../src/store/tutorialAccess';
import type { Port } from '../../../src/transport/transport';
import { BoardLink } from '../servoid/board';

/** 只读取主控序列号，交给浏览器记住之前先释放设备。 */
export async function readDeviceSerial(port: Port): Promise<string> {
  const link = await BoardLink.open(port);
  await link.close();
  // INFO 解码已保证 12 个字节；空白编号无法用于识别主控。
  if (isBlankSerial(link.serial)) {
    throw new ProtocolError('missing board serial number');
  }
  return link.serial;
}
