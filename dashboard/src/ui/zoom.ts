// 整页放大（theme.css 的 html { zoom: var(--page-zoom) }）。Chrome 里鼠标坐标和 getBoundingClientRect
// 是放大后的屏幕像素，CSS 写的长度和 clientWidth 是放大前的：两边换算都乘或除这个倍数。

export const pageZoom = (): number => (document.documentElement as { currentCSSZoom?: number }).currentCSSZoom ?? 1;
