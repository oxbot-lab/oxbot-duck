// 线条图标，跟着文字颜色走。

type IconProps = { size?: number };

const svg = (size: number, children: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const UsbIcon = ({ size = 22 }: IconProps) =>
  svg(size, <>
    <path d="M12 3v14" />
    <path d="M9 6l3-3 3 3" />
    <path d="M12 13l-4-2.5V8" />
    <circle cx="8" cy="7" r="1" />
    <path d="M12 15l4-2.5V10" />
    <rect x="15" y="8" width="2" height="2" />
    <circle cx="12" cy="19" r="2" />
  </>);

export const BluetoothIcon = ({ size = 22 }: IconProps) => svg(size, <path d="M7 7l10 10-5 4V3l5 4L7 17" />);

export const WifiIcon = ({ size = 22 }: IconProps) =>
  svg(size, <>
    <path d="M2.5 8.8a15 15 0 0 1 19 0" />
    <path d="M6 12.5a10 10 0 0 1 12 0" />
    <path d="M9.5 16.2a5 5 0 0 1 5 0" />
    <circle cx="12" cy="19.5" r="1.2" fill="currentColor" stroke="none" />
  </>);

export const LockIcon = ({ size = 12 }: IconProps) =>
  svg(size, <>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </>);

/** 顶栏切深色的按钮（现在是浅色时显示） */
export const MoonIcon = ({ size = 18 }: IconProps) => svg(size, <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />);

/** 顶栏切浅色的按钮（现在是深色时显示） */
export const SunIcon = ({ size = 18 }: IconProps) =>
  svg(size, <>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4" />
  </>);
