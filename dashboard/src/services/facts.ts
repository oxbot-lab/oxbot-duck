// 把仓库里的连接和状态合成 capabilities.ts 要的 DeviceFacts，页面和模块用它判断能不能做。

import type { Blocker, DeviceFacts, FeatureRule } from '../capabilities/capabilities';
import { actionBlocker, pageBlocker } from '../capabilities/capabilities';
import { useDuckState } from './index';

export function useFacts(): DeviceFacts | null {
  const port = useDuckState((s) => s.port);
  const status = useDuckState((s) => s.status);
  const info = useDuckState((s) => s.info);
  return port ? { port, status, info } : null;
}

export function usePageBlocker(rule: FeatureRule): Blocker | null {
  const facts = useFacts();
  return facts ? pageBlocker(rule, facts) : 'checking';
}

export function useActionBlocker(rule: FeatureRule): Blocker | null {
  const facts = useFacts();
  return facts ? actionBlocker(rule, facts) : 'checking';
}
