import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect } from 'react';
import { RouterProvider } from 'react-router';
import { useT } from '../i18n';
import { defaultServices, ServicesProvider } from '../services';
import { autoConnectUsb, connectDemo, demoUsb } from '../store/connect';
import { takeDemoFromUrl } from './demoUrl';
import { queryClient } from './queryClient';
import { router } from './router';
import { pageZoom } from '../ui/zoom';

export function App() {
  const { lang } = useT();

  // 标签页的标题跟着页面走（Shell.tsx 的 Root）
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang]);

  useEffect(() => {
    // 只用这一次：读完网址上就没了，刷新、后退都不会又连上演示
    const demo = takeDemoFromUrl();
    if (demo) {
      // &dfufail：演示"重启进不了 DFU"，看更新固件页的提示
      if (demo.dfuFail) {
        demoUsb.failNextEntry();
      }
      void connectDemo(demo.port, demo.walking);
      return;
    }
    void autoConnectUsb();
    // 以前授权过的机器鸭插上时自动连
    const onPlug = () => void autoConnectUsb();
    navigator.serial?.addEventListener('connect', onPlug);
    return () => navigator.serial?.removeEventListener('connect', onPlug);
  }, []);

  useEffect(() => {
    // 玻璃表面跟着鼠标的光泽。鼠标坐标是放大后的像素，CSS 长度会再放大一次，先除掉
    const onMove = (e: PointerEvent) => {
      const zoom = pageZoom();
      document.documentElement.style.setProperty('--px', `${e.clientX / zoom}px`);
      document.documentElement.style.setProperty('--py', `${e.clientY / zoom}px`);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <ServicesProvider value={defaultServices}>
        <RouterProvider router={router} />
      </ServicesProvider>
    </QueryClientProvider>
  );
}
