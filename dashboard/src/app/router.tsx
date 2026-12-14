// 路由：React Router 的井号路由（网址像 #/models），刷新后还在同一页，也能直接发链接，放在任何静态网站上都行。
// 网址决定外壳，连接变了不换外壳（换了外壳页面会被卸下，它手里的东西就没了）：
// - #/connect：连接页；
// - #/<id>：菜单里的页，菜单外壳（Shell）；没连着机器鸭时跳到连接页，记着从哪来（screenHold.ts 的 holdRules）；
// - #/tool/<id>：从连接页"不连 Oxbot Duck 也能用"那一排进的页，简单外壳（ToolFrame），连没连着机器鸭都一样。
// 没有的地址回到概览。

import { createHashRouter, Navigate } from 'react-router';
import { ConnectPage } from './ConnectPage';
import { PageGate, Root, Shell, ToolFrame } from './Shell';
import { MODULES } from './pages';

export const router = createHashRouter([
  {
    path: '/',
    element: <Root />,
    children: [
      { index: true, element: <Navigate to="/overview" replace /> },
      { path: 'connect', element: <ConnectPage /> },
      { path: 'tool/:id', element: <ToolFrame /> },
      {
        element: <Shell />,
        children: MODULES.filter((m) => m.group).map((m) => ({ path: m.id, element: <PageGate module={m} /> })),
      },
      { path: 'perception', element: <Navigate to="/drive" replace /> },
      { path: 'drive/perception', element: <Navigate to="/drive" replace /> },
      { path: '*', element: <Navigate to="/overview" replace /> },
    ],
  },
]);

export const goTo = (page: string): void => void router.navigate(`/${page}`);
