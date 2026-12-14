// Active control-page observers share each companion session’s health and ranging data.

import { useQuery } from '@tanstack/react-query';
import { useSession } from '../../services';
import type { CompanionHealth, CompanionTofStatus } from './logic';

export function useCompanionHealth(enabled = true) {
  const { session, sessionId } = useSession();
  const companion = session?.companion ?? null;
  const intervalMs = companion?.kind === 'ble' ? 3000 : 1500;
  return useQuery({
    queryKey: ['perception', 'health', sessionId],
    enabled: enabled && !!companion,
    queryFn: () => companion!.call<CompanionHealth>('health'),
    refetchInterval: intervalMs,
  });
}

export function useCompanionTof(enabled = true) {
  const { session, sessionId } = useSession();
  const companion = session?.companion ?? null;
  const intervalMs = companion?.kind === 'ble' ? 800 : 250;
  return useQuery({
    queryKey: ['perception', 'tof', sessionId],
    enabled: enabled && !!companion,
    queryFn: () => companion!.call<CompanionTofStatus>('tof_frame'),
    refetchInterval: (query) => (query.state.data?.ranging ? intervalMs : false),
  });
}
