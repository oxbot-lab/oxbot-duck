// 引导标定左边的三维画面。three.js 和画面的代码（scene.ts）在这里才动态加载，不拖慢别的页；
// 整机模型从 Oxbot CDN 加载，加载失败时只显示一句说明，右边的步骤照常能做。

import type { RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import type { LivePose, RobotScene, SceneMode } from './scene';
import type { CalibrationKey } from './strings';

const MODEL_URL = 'https://cdn.oxbot.cn/oxbot-duck/v1/robot/oxbot-duck.glb';

interface Props {
  mode: SceneMode;
  /** 整机检查时的读数；画面每一帧读一次，不经过 React */
  live: RefObject<LivePose | null>;
  /** 画面下方的一句说明（这一步怎么摆） */
  caption: string | null;
  /** 这块画面叫什么（读屏用）；不给就是"标定的四步" */
  label?: string;
}

export function RobotStage({ mode, live, caption, label }: Props) {
  const { t } = useT<CalibrationKey>('calibration');
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<RobotScene | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading');

  useEffect(() => {
    const element = host.current;
    if (!element) {
      return;
    }
    let alive = true;
    let created: RobotScene | null = null;
    void (async () => {
      try {
        const { RobotScene } = await import('./scene');
        if (!alive) {
          return;
        }
        const accent = getComputedStyle(document.documentElement).getPropertyValue('--red').trim() || '#e51d2d';
        created = new RobotScene(element, accent);
        created.setLive(() => live.current);
        scene.current = created;
        await created.load(MODEL_URL);
        if (alive) {
          setState('ready');
        }
      } catch {
        if (alive) {
          setState('missing');
        }
      }
    })();
    return () => {
      alive = false;
      created?.dispose();
      scene.current = null;
    };
  }, [live]);

  // 画面是页面以外的东西：这一步换了，告诉它
  useEffect(() => {
    scene.current?.setMode(mode);
  }, [mode, state]);

  return (
    <section className="liquid glass-card robot-stage" aria-label={label ?? t('guide.stages')}>
      <div className="robot-canvas" ref={host} />
      {state === 'loading' && (
        <p className="robot-note" role="status">
          <span className="spinner" />
          {t('stage.loading')}
        </p>
      )}
      {state === 'missing' && <p className="robot-note">{t('stage.missing')}</p>}
      {state === 'ready' && (
        <>
          <p className="robot-hint">{t('stage.hint')}</p>
          {caption && <p className="robot-caption">{caption}</p>}
          <button className="btn btn-glass robot-reset" onClick={() => scene.current?.resetView()}>
            {t('stage.reset')}
          </button>
        </>
      )}
    </section>
  );
}
