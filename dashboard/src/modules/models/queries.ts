// 读板上 15 个位置装了什么（MODELS 的 READ；走路模型在位置 0），用 TanStack Query 管"读、等、失败"。
// 缓存的键里带着这次连接的编号：换了连接（重连、换板子）就重新读。

import { useQuery } from '@tanstack/react-query';
import { pageBlocker } from '../../capabilities/capabilities';
import { Op } from '../../protocol/commands';
import type { DuckConnection } from '../../services';
import { retryWhileBusy, useSession } from '../../services';
import { useFacts } from '../../services/facts';
import type { AskModels } from './flow';
import { libraryUpdates } from './logic';
import type { ModelInfo } from './protocol';
import { decodeModelInfo, modelsRequest, SlotState, SLOTS } from './protocol';
import { modelsRule } from './rule';

type Link = Pick<DuckConnection, 'request'>;

export const modelInfosKey = (sessionId: number) => ['models', 'infos', sessionId] as const;

/** 发一条 MODELS、解回复；超时由调用的一步给（擦除、写页、COMMIT 各不一样） */
export const askModels =
  (link: Link): AskModels =>
  async (payload, timeoutMs) =>
    decodeModelInfo(await link.request(Op.MODELS, payload, { timeoutMs }));

export interface ModelInfos {
  /** 每个位置的 INFO；没读到的位置没有 */
  infos: Partial<Record<number, ModelInfo>>;
  /** 有的位置没读到 */
  failed: boolean;
}

/**
 * 读每个位置的 READ。装完一个模型以后，板子在后台把走路模型读回 SRAM，别的位置暂时报"正忙"：
 * 等一会儿再读，最多 3 秒。
 */
export async function readModelInfos(link: Link, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))): Promise<ModelInfos> {
  const ask = askModels(link);
  const end = performance.now() + 3000;
  for (;;) {
    const infos: Partial<Record<number, ModelInfo>> = {};
    let failed = false;
    for (const slot of SLOTS) {
      try {
        infos[slot] = await retryWhileBusy(() => ask(modelsRequest.read(slot), 600));
      } catch {
        failed = true;
      }
    }
    const busy = SLOTS.some((slot) => infos[slot]?.slot_state === SlotState.BUSY);
    if (!busy || performance.now() >= end) {
      return { infos, failed };
    }
    await sleep(200);
  }
}

/** 板上的位置；这块板子、这个端点不能读时不发请求 */
export function useModelInfos() {
  const { session, sessionId } = useSession();
  const facts = useFacts();
  const allowed = !!facts && pageBlocker(modelsRule, facts) === null;
  return useQuery({
    queryKey: modelInfosKey(sessionId),
    enabled: !!session && allowed,
    queryFn: () => {
      if (!session) {
        throw new Error('not connected');
      }
      return readModelInfos(session);
    },
  });
}

/**
 * 菜单上"模型"旁边标的数：模型库里几个动作能装上（板上没有的、装着旧版本的）。连上以后菜单一画出来就读一次各个位置，
 * 和模型页用同一份缓存，不重复读。
 */
export function useUpdateCount(): number {
  const infos = useModelInfos().data?.infos;
  return infos ? libraryUpdates(infos).length : 0;
}
