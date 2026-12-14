// 盖住整页的框：居中一张卡，标题、正文、底下一排按钮。控制页离开时问一声、连上以后有新版本都用它。
// 打开时焦点在第一个按钮上：第一个放不做事的那个选择（留下、稍后），Esc、点框外面也是它（onDismiss）。

import type { ReactNode } from 'react';
import { useEffect, useId, useRef } from 'react';

export function Dialog({ title, children, actions, onDismiss, alert = false }: {
  title: string;
  children: ReactNode;
  /** 底下的按钮，第一个是 onDismiss 那个 */
  actions: ReactNode;
  onDismiss: () => void;
  /** 要马上回答的（alertdialog） */
  alert?: boolean;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector<HTMLButtonElement>('.dialog-actions button')?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onDismiss();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);
  return (
    <div className="dialog-scrim" onClick={onDismiss}>
      <div
        ref={box}
        className="liquid glass-card card dialog"
        role={alert ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={`${id}title`}
        aria-describedby={`${id}body`}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={`${id}title`}>{title}</h2>
        <div id={`${id}body`}>{children}</div>
        <div className="dialog-actions">{actions}</div>
      </div>
    </div>
  );
}
