// 固定格式的回复按"至少多长"解：固件以后往末尾加字段，旧网页照样解得出认识的部分；短了照样报错。
// 靠长度分辨是哪一种回复的（引导标定的几种回复）、本来就按"至少多长"解的（模型槽位）不在这里。

import { expect, test } from 'vitest';
import { decodeAuxPort } from '../../src/modules/auxPort/protocol';
import { decodeDrive } from '../../src/modules/drive/protocol';
import { decodeServoInfo } from '../../src/modules/overview/protocol';
import { decodeSwitches } from '../../src/modules/receiver/protocol';
import { decodeRc } from '../../src/protocol/rc';
import { decodeStatus } from '../../src/protocol/status';
import type { Vector } from '../helpers';
import { bytesOf, fixture } from '../helpers';

const onboard = fixture<Record<'status' | 'rc' | 'switches' | 'drive' | 'aux_port', Vector[]>>('duck-onboard-vectors.json');
const real = fixture<{ servo_info: Vector[] }>('real-board-vectors.json');

const cases: [string, Vector[], (bytes: Uint8Array) => unknown][] = [
  ['STATUS', onboard.status, decodeStatus],
  ['RC', onboard.rc, decodeRc],
  ['SWITCHES', onboard.switches, decodeSwitches],
  ['DRIVE（一份 STATUS）', onboard.drive, decodeDrive],
  ['AUX_PORT', onboard.aux_port, decodeAuxPort],
  ['SERVO_INFO', real.servo_info, decodeServoInfo],
];

test.each(cases)('%s：末尾多几个字节，解出来和原来一样；少一个字节报错', (_name, vectors, decode) => {
  for (const v of vectors) {
    const bytes = bytesOf(v);
    const longer = new Uint8Array([...bytes, 0xaa, 0x55, 0x01]);
    expect(decode(longer)).toEqual(decode(bytes));
    expect(() => decode(bytes.subarray(0, bytes.length - 1))).toThrow();
  }
});
