// 读写板子上的 GPS 插座设置，用 TanStack Query 管"读、等、失败、改完更新缓存"。
// 缓存的键里带着这次连接的编号：换了连接（重连、换板子、板子重启以后自动重连）就重新读。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { pageBlocker } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';
import { clearsSoon } from '../../protocol/errors';
import { useSession } from '../../services';
import { useFacts } from '../../services/facts';
import type { AuxPortInfo, PortChoice } from './protocol';
import { auxPortRequest, decodeAuxPort } from './protocol';
import { auxPortRule } from './rule';

/** 存进片外 Flash 要多等一会儿 */
const EXTRA_MS = 300;

const auxPortKey = (sessionId: number) => ['auxPort', 'setting', sessionId] as const;

/** 板子说片外 Flash 正忙（FLASH_BUSY）就过一会儿再试，最多约 3 秒；别的失败（上着力、没有这条命令、连接断了）不重试，马上说原因 */
const retryBusy = (failureCount: number, error: unknown) => clearsSoon(error) && failureCount < 30;
const retryDelay = 100;

/** 现在的设置。这块板子、这个端点不能读（固件没有这条命令）时不发请求，data 一直是 undefined */
export function useAuxPort() {
  const { session, sessionId } = useSession();
  const facts = useFacts();
  const allowed = !!facts && pageBlocker(auxPortRule, facts) === null;
  return useQuery({
    queryKey: auxPortKey(sessionId),
    enabled: !!session && allowed,
    queryFn: async (): Promise<AuxPortInfo> => decodeAuxPort(await session!.request(Op.AUX_PORT, auxPortRequest.read(), { extraMs: EXTRA_MS })),
    retry: retryBusy,
    retryDelay,
  });
}

/** 保存；成功以后直接用板子的回复更新缓存，不用再读一次 */
export function useSaveAuxPort() {
  const client = useQueryClient();
  const { session, sessionId } = useSession();
  return useMutation({
    mutationFn: async (choice: PortChoice): Promise<AuxPortInfo> => {
      if (!session) {
        throw new Error('not connected');
      }
      return decodeAuxPort(await session.request(Op.AUX_PORT, auxPortRequest.save(choice), { extraMs: EXTRA_MS }));
    },
    retry: (count, error) => retryBusy(count, error) && count < 20,
    retryDelay,
    onSuccess: (info) => client.setQueryData(auxPortKey(sessionId), info),
  });
}
