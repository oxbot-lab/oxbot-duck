// 读写板子上的开关设置（SWITCHES），用 TanStack Query 管"读、等、失败、改完更新缓存"。
// 缓存的键里带着这次连接的编号：换了连接（重连、换板子）就重新读。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { pageBlocker } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';
import { clearsSoon } from '../../protocol/errors';
import { useSession } from '../../services';
import { useFacts } from '../../services/facts';
import type { SwitchesInfo, SwitchChoice } from './protocol';
import { switchesRequest, decodeSwitches } from './protocol';
import { switchesRule } from './rule';

/** 存进片外 Flash 要多等一会儿 */
const EXTRA_MS = 300;

const switchesKey = (sessionId: number) => ['switches', 'info', sessionId] as const;

/**
 * 板子说片外 Flash 正忙（FLASH_BUSY，比如刚装完模型，2026-11-16 真板上看到）就过一会儿再试，最多约 3 秒。
 * 别的失败（上着力、固件没有这条命令、连接断了）不重试，马上说原因。
 */
const retryBusy = (failureCount: number, error: unknown) => clearsSoon(error) && failureCount < 30;
const retryDelay = 100;

/** 现在的开关设置。这块板子、这个端点不能读（蓝牙口、不是 walk-all 固件）时不发请求，data 一直是 undefined */
export function useSwitches() {
  const { session, sessionId } = useSession();
  const facts = useFacts();
  const allowed = !!facts && pageBlocker(switchesRule, facts) === null;
  return useQuery({
    queryKey: switchesKey(sessionId),
    enabled: !!session && allowed,
    queryFn: async (): Promise<SwitchesInfo> => decodeSwitches(await session!.request(Op.SWITCHES, switchesRequest.read(), { extraMs: EXTRA_MS })),
    retry: retryBusy,
    retryDelay,
  });
}

/** 保存；成功以后直接用板子的回复更新缓存，不用再读一次 */
export function useSaveSwitches() {
  const client = useQueryClient();
  const { session, sessionId } = useSession();
  return useMutation({
    mutationFn: async (choice: SwitchChoice): Promise<SwitchesInfo> => {
      if (!session) {
        throw new Error('not connected');
      }
      return decodeSwitches(await session.request(Op.SWITCHES, switchesRequest.save(choice), { extraMs: EXTRA_MS }));
    },
    retry: (count, error) => retryBusy(count, error) && count < 20,
    retryDelay,
    onSuccess: (info) => client.setQueryData(switchesKey(sessionId), info),
  });
}
