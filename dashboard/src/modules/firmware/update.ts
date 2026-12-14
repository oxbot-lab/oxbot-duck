// 连上以后主控固件有新版本就弹框（外壳的 app/UpdateOffers.tsx）：板上的是列表里旧的一份时，列出比它新的每一份更新了什么。
// 板上不是网页发布的（自己编的）不弹，固件页上照样写"可以安装"。

import { useDuckState } from '../../services';
import type { UpdateOffer } from '../types';
import { firmwareReleaseName, newerReleases } from './releases';

export function useFirmwareUpdate(): UpdateOffer | null {
  const board = useDuckState((s) => s.info);
  const viaCompanion = useDuckState((s) => s.port === 'lan' || s.companionKind !== null);
  if (viaCompanion) {
    return null;
  }
  const newer = board ? newerReleases(board.firmware, board.commit) : [];
  const latest = newer[0];
  if (!latest) {
    return null;
  }
  return { id: `${latest.version} ${latest.commit}`, releases: newer.map((r) => ({ name: firmwareReleaseName(r), notes: r.notes })) };
}
