// 独占板子的长任务：更新固件，装模型，设置舵机，引导标定设零点、采 IMU。
// 这些都要连着发很多条命令，有的还要板子重启，两件同时做会互相打断，所以同一时间只做一件。
//
// 模块开始时 claimBoard(自己的 id)：拿到了就做，做完调它返回的函数放开；拿不到（别的模块在做）就不开始。
// 页面画按钮时问 useBoardBusy(自己的 id)：别的模块在做时是它的 id，按钮灰掉，写上是哪一页在做（那个模块菜单上的名字）。
// 模块之间不用互相引用、互相点名；加一个长任务也不用去改别的模块。不用 React，模块的 store.ts 能用。

import { create } from 'zustand';

const useBoard = create<{ owner: string | null }>()(() => ({ owner: null }));

/** 开始独占板子。拿到了返回放开的函数（调多次只算一次）；别的模块、或者自己上一件还没做完，返回 null */
export function claimBoard(owner: string): (() => void) | null {
  if (useBoard.getState().owner !== null) {
    return null;
  }
  useBoard.setState({ owner });
  let released = false;
  return () => {
    if (!released) {
      released = true;
      useBoard.setState((s) => (s.owner === owner ? { owner: null } : s));
    }
  };
}

/** 现在是谁在独占板子；没有是 null */
export const boardOwner = (): string | null => useBoard.getState().owner;

/** 页面用：别的模块正在独占板子时是它的 id；没人在做、或者是自己在做，是 null */
export const useBoardBusy = (self: string): string | null => useBoard((s) => (s.owner !== null && s.owner !== self ? s.owner : null));
