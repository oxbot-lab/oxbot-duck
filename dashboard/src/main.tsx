import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { createDemoChip, createDemoHandlers, registerModuleStrings } from './app/pages';
import { configureModules, restoreLanOnReload } from './store/connect';
import './ui/theme.css';
import './ui/app.css';
import { initTheme } from './ui/theme';

initTheme();

// 各模块的词条注册成 i18next 命名空间；演示用的模拟板子装上各模块的命令处理（和蓝牙芯片的）；连上以后试探各模块要试探的命令
registerModuleStrings();
configureModules({ demoHandlers: createDemoHandlers(), demoChip: createDemoChip() });

restoreLanOnReload();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
