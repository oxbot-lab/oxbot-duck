import { createPortal } from 'react-dom';

/**
 * Oxbot 的 loading：盖住整页的 20% 黑色遮罩，中间的"x"不动、外圈每秒转一圈，下面一行白字；从屏幕下面滑上来，
 * 停在中线往下三分之一屏高的地方。图在 public/oxbot-loading/。
 * 要等、又不能做别的事的时候用（正在连接），不在页面里插一条提示把内容挤开。
 * 挂在 body 上：放在哪一页里都盖住整个窗口，不受外面卡片的玻璃效果影响。
 */
export function OxbotLoading({ text }: { text: string }) {
  const base = `${import.meta.env.BASE_URL}oxbot-loading/`;
  return createPortal(
    <div className="oxbot-loading" role="status">
      <div className="oxbot-loading-body">
        <div className="oxbot-loading-mark">
          <img className="ring" src={`${base}ring.png`} alt="" />
          <img className="x" src={`${base}mark.png`} alt="" />
        </div>
        <p className="oxbot-loading-text">{text}</p>
      </div>
    </div>,
    document.body,
  );
}
