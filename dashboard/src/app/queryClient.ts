// 读写板子的数据（TanStack Query）。默认不重试（板子的错误大多重试也没用），各模块只对"片外 Flash 在忙"（FLASH_BUSY，link/retry.ts）重试；
// 切回这个标签页时不重读：数据只在这条连接上变。

import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
