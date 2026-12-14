import type { ReactNode } from 'react';

const Svg = ({ children, filled = false }: { children: ReactNode; filled?: boolean }) => (
  <svg viewBox="0 0 24 24" width="20" height="20" fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'}
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

export const IconPlay = () => <Svg filled><path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5Z" /></Svg>;
export const IconPause = () => <Svg filled><rect x="6.5" y="5" width="4" height="14" rx="1" /><rect x="13.5" y="5" width="4" height="14" rx="1" /></Svg>;
export const IconPrev = () => <Svg><path d="M6 5v14" /><path d="M19 6.5v11a.6.6 0 0 1-.93.5L9.5 12.5a.6.6 0 0 1 0-1l8.57-5.5a.6.6 0 0 1 .93.5Z" /></Svg>;
export const IconNext = () => <Svg><path d="M18 5v14" /><path d="M5 6.5v11a.6.6 0 0 0 .93.5l8.57-5.5a.6.6 0 0 0 0-1L5.93 6a.6.6 0 0 0-.93.5Z" /></Svg>;
export const IconReplay = () => <Svg><path d="M4 12a8 8 0 1 0 2.6-5.9" /><path d="M4 4.5V9h4.5" /></Svg>;
export const IconVolume = () => <Svg><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" /><path d="M15.5 9a4 4 0 0 1 0 6" /><path d="M18 6.5a7.5 7.5 0 0 1 0 11" /></Svg>;
export const IconMuted = () => <Svg><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" /><path d="m16 9.5 5 5" /><path d="m21 9.5-5 5" /></Svg>;
export const IconView = () => <Svg><path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" /><path d="M4 7.5 12 12l8-4.5" /><path d="M12 12v9" /></Svg>;
export const IconList = () => <Svg><path d="M8 6h12" /><path d="M8 12h12" /><path d="M8 18h12" /><path d="M4 6h.01" /><path d="M4 12h.01" /><path d="M4 18h.01" /></Svg>;
export const IconInfo = () => <Svg><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M9 9h6" /><path d="M9 13h6" /><path d="M9 17h3" /></Svg>;
export const IconChevron = () => <Svg><path d="m9 6 6 6-6 6" /></Svg>;
export const IconAlert = () => <Svg><path d="M12 4 3 19.5h18L12 4Z" /><path d="M12 10v4.5" /><path d="M12 17h.01" /></Svg>;
export const IconClock = () => <Svg><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Svg>;
