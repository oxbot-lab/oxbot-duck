// RC：板载接收机的 16 个通道和链路统计，64 字节，字段紧挨着、没有保留字节。
// 格式见 duck-onboard docs/protocol.md，字段名和它的 tools/servo_bridge.py 的 BridgeClient.rc() 一样。

import { Reader } from './bytes';
import { ProtocolError } from './errors';

export const RC_SIZE = 64;
export const RC_VERSION = 1;

export interface RcSnapshot {
  has_channels: boolean;
  has_link: boolean;
  channels_age_ms: number | null;
  channels_raw: number[] | null;
  channels_us: number[] | null;
  link_age_ms: number | null;
  uplink_rssi_dbm: [number, number] | null;
  uplink_link_quality: number | null;
  uplink_snr_db: number | null;
  downlink_rssi_dbm: number | null;
  downlink_link_quality: number | null;
  rc_frames: number;
  crc_errors: number;
  uart_errors: number;
}

/** Python 的 round()：正好一半时取偶数 */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  return d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f;
}

/** CRSF 通道值换成微秒，和 Betaflight 一样 */
export const crsfToUs = (v: number): number => roundHalfEven(((v - 992) * 5) / 8 + 1500);

export function decodeRc(bytes: Uint8Array): RcSnapshot {
  // 至少这么长：末尾多出来的（以后加的字段）先不认
  if (bytes.length < RC_SIZE) {
    throw new ProtocolError(`RC response must contain at least ${RC_SIZE} data bytes`);
  }
  const r = new Reader(bytes);
  const version = r.u8(0);
  const flags = r.u8(1);
  if (version !== RC_VERSION || flags & ~3) {
    throw new ProtocolError('unsupported RC version or flags');
  }
  const hasChannels = !!(flags & 1);
  const hasLink = !!(flags & 2);
  const channels = r.many('u16', 32, 16);
  const link = r.many('u8', 22, 10);
  const at = (i: number) => link[i] ?? 0;
  const snr = (v: number) => (v > 127 ? v - 256 : v);
  return {
    has_channels: hasChannels,
    has_link: hasLink,
    channels_age_ms: hasChannels ? r.u32(2) : null,
    channels_raw: hasChannels ? channels : null,
    channels_us: hasChannels ? channels.map(crsfToUs) : null,
    link_age_ms: hasLink ? r.u32(6) : null,
    uplink_rssi_dbm: hasLink ? [-at(0), -at(1)] : null,
    uplink_link_quality: hasLink ? at(2) : null,
    uplink_snr_db: hasLink ? snr(at(3)) : null,
    downlink_rssi_dbm: hasLink ? -at(7) : null,
    downlink_link_quality: hasLink ? at(8) : null,
    rc_frames: r.u32(10),
    crc_errors: r.u32(14),
    uart_errors: r.u32(18),
  };
}
