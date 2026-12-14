// 读 15 个舵机，用 TanStack Query 管"读、等、失败"。缓存的键里带着这次连接的编号：换了连接就不算数。
// 概览页开着就一直读：让这个查询按端点的节奏（session.timing.bulkEveryMs）自己重读。

import { useQuery } from '@tanstack/react-query';
import type { DuckConnection } from '../../services';
import { Op } from '../../protocol/commands';
import { useDuckState, useSession } from '../../services';
import type { ServoReading } from './protocol';
import { decodeServoFault, decodeServoInfo } from './protocol';

type Link = Pick<DuckConnection, 'request'>;

/** 15 个舵机都不回应时板子要 30 ms，再加上蓝牙传 268 字节 */
const EXTRA_MS = 500;

export async function readServos(link: Link): Promise<ServoReading[]> {
  return decodeServoInfo(await link.request(Op.SERVO_INFO, new Uint8Array(), { extraMs: EXTRA_MS }));
}

/**
 * 舵机读数，一直读：能读的时候（松力、这次连接能用 SERVO_INFO）按端点的节奏自己重读，一次读完再等，不叠请求。
 * 不能读的时候（上着力，板子会回 NOT_NOW / WALKING）停下，能读了接着读。
 */
export function useServoReadings(allowed: boolean) {
  const { session, sessionId } = useSession();
  return useQuery({
    queryKey: ['overview', 'servos', sessionId],
    enabled: !!session && allowed,
    queryFn: () => {
      if (!session) {
        throw new Error('not connected');
      }
      return readServos(session);
    },
    refetchInterval: session && allowed ? session.timing.bulkEveryMs : false,
  });
}

/** 最近一次舵机读写失败时的电池（BUS_DIAGNOSTICS 的末尾），概览页开着就每秒读一次 */
export function useServoFault() {
  const { session, sessionId } = useSession();
  const supported = useDuckState((state) => state.info?.commands[Op.BUS_DIAGNOSTICS] === 1);
  return useQuery({
    queryKey: ['overview', 'servoFault', sessionId],
    enabled: !!session && supported,
    queryFn: async () => {
      if (!session) throw new Error('not connected');
      return decodeServoFault(await session.request(Op.BUS_DIAGNOSTICS));
    },
    refetchInterval: session && supported ? 1000 : false,
  });
}
