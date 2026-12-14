// 板子说"现在不行"（NOT_NOW）时带着原因。只有一种是等一会儿自己就好的：片外 Flash 在忙
// （protocol/errors.ts 的 clearsSoon）。别的（机器鸭上着力、别的连接占着舵机、标定在采样……）等也没用，马上把原因交给页面去说。
// 真板上 2026-11-16 看到：装完一个模型以后，板子在后台把啄地读回 SRAM 的这段时间里，片外 Flash 一直忙。
// 这里只是多等一会儿再试；一直忙就把最后一次的错误抛出去，由页面说明原因。

import { clearsSoon } from '../protocol/errors';

export interface BusyRetryOptions {
  /** 最多等多久，毫秒 */
  withinMs?: number;
  everyMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function retryWhileBusy<T>(attempt: () => Promise<T>, options: BusyRetryOptions = {}): Promise<T> {
  const { withinMs = 3000, everyMs = 100 } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => performance.now());
  const end = now() + withinMs;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!clearsSoon(error) || now() >= end) {
        throw error;
      }
      await sleep(everyMs);
    }
  }
}
