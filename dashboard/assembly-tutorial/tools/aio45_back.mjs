#!/usr/bin/env node
// 给装配教程的模型补上 FLOW AIO45 的背面（第 5.3 节在背面焊线要用）。
//
// FreeCAD 导出的板子背面只是一块平板加三个粗略的方块。这个脚本把它们换成细致的背面：凸起的中间小板和三颗芯片
// （第四颗在产品贴纸下面），白色的 Buzzer/LED（5V LED G BZ+ BZ-）、GPS（SCL SDA T7 R7 G 4V5）、摄像头（CAM G 5V）
// 插座和它们的焊脚，天线座；再贴两张图：电机、电池的半孔焊盘和电机编号，十二颗 MOS 管，电容和小元件，
// SBUS、VTX PIT 两组跳线焊盘，天线引线，中间小板上的测试焊盘和贴纸。位置照 FLOW AIO 说明书里的背面图
// （oxbot.cn/static/image/flow-aio-manual/image14.png），以板边和正面的电机焊盘对齐；是估计值，误差约 0.5 mm，
// 和板子模型的其余部分一样。插针间距照那张图。
//
//   node assembly-tutorial/tools/aio45_back.mjs <输入.glb> <输出.glb>
//
// 输入要用没补过的模型（补过的再补一次，新背面会被当成旧的删掉一部分）。
// 坐标：aio45.py 的板子坐标（厂家正面图：+X 朝 USB 一边，+Y 朝上，Z = 0 是 PCB 底面，背面在 Z < 0）。
// GLB 里板子绕 Z 转了 180°，节点坐标 = (-x, z - 0.8, y) mm。
// 贴图按从下往上看画（正面图的镜像），存成 aio45-back/ 里的 SVG；装了 Playwright 时用它的 Chromium 转成透明底的 PNG，
// 没装就用 aio45-back/ 里已有的 PNG（改了画法要装上 Playwright 重新生成）。

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

const here = dirname(fileURLToPath(import.meta.url));

// ---- Geometry (board frame, mm) -------------------------------------------------------------------------------
const HALF = 17.9, CUT = 5.2, SLOT = 12.75, SLOT_R = 1.6;
/** Raised centre board on the back, its chips, and its height below the main PCB. */
export const MODULE = { x0: -9.6, x1: 10.0, y0: -9.1, y1: 8.0, gap: 0.45, t: 0.8 };
// The fourth chip (x 1.6..6.7, y -7.8..-3.1) is under the product sticker, drawn flat on the centre board's texture.
const CHIPS = [[2.0, 6.7, 0.0, 5.1], [-6.6, -1.4, 2.2, 6.6], [-6.6, -1.4, -4.9, -0.8]];
/** U.FL antenna socket beside the camera connector. */
const UFL = [1.4, 3.0, 14.3, 15.9];
const CHIP_T = 0.8;
/** Connectors: housing box, which side the opening faces (towards the board centre) and the solder leads (outer side). */
export const CONNECTORS = {
  power: { label: 'Buzzer/LED', x0: 11.4, x1: 16.0, y0: 1.2, y1: 9.7, h: 2.6, open: '-x', lead: [16.0, 16.9],
    pins: [['5V', 8.88], ['LED', 7.18], ['G', 5.47], ['BZ+', 3.77], ['BZ-', 2.06]] },
  gps: { label: 'GPS', x0: -15.2, x1: -10.8, y0: -9.4, y1: -0.1, h: 2.6, open: '+x', lead: [-16.1, -15.2],
    pins: [['SCL', -1.0], ['SDA', -2.5], ['T7', -4.07], ['R7', -5.58], ['G', -7.15], ['4V5', -8.52]] },
  camera: { label: 'Camera', x0: 4.6, x1: 10.2, y0: 11.8, y1: 15.0, h: 2.6, open: '-y', lead: [15.0, 15.9],
    pins: [['CAM', 9.14], ['G', 7.42], ['5V', 5.71]] },
};
/** Where a wire is soldered: the middle of the lead pad, on the outside of the board (z below the PCB underside). */
export function leadPoint(connector, pin) {
  const c = CONNECTORS[connector];
  const at = c.pins.find(([name]) => name === pin)[1];
  const mid = (c.lead[0] + c.lead[1]) / 2;
  return c.open === '-y' ? [at, mid, -0.3] : [mid, at, -0.3];
}
const MOTOR_PADS = [[-9.24, 1], [-5.71, 1], [-2.17, 1], [9.71, -1, 'x'], [6.21, -1, 'x'], [2.67, -1, 'x'], [-1.91, 1, 'x'], [-5.44, 1, 'x'], [-8.98, 1, 'x'], [2.41, -1], [5.93, -1], [9.46, -1]];
const FETS = [[-1.6, 13.5], [-5.0, 13.5], [-8.4, 13.5], [13.7, -1.0], [13.7, -4.3], [13.7, -7.7], [-12.7, 8.9], [-12.7, 5.5], [-12.7, 1.9], [8.8, -12.6], [5.7, -12.6], [2.5, -12.6]];

// ---- Textures (drawn as seen from below: image x = -board x) ------------------------------------------------
const PX = 25, SPAN = 40;                                       // 25 px/mm over a 40 mm square, centred on the board
const bx = (x) => (500 - x * PX).toFixed(1), by = (y) => (500 - y * PX).toFixed(1), mm = (v) => (v * PX).toFixed(1);
const rect = (x0, x1, y0, y1, fill, extra = '') => `<rect x="${bx(Math.max(x0, x1))}" y="${by(Math.max(y0, y1))}" width="${mm(Math.abs(x1 - x0))}" height="${mm(Math.abs(y1 - y0))}" fill="${fill}" ${extra}/>`;

function outlinePath() {
  const pts = [[HALF - CUT, -HALF], [HALF, -HALF + CUT], [HALF, HALF - CUT], [HALF - CUT, HALF], [-HALF + CUT, HALF], [-HALF, HALF - CUT], [-HALF, -HALF + CUT], [-HALF + CUT, -HALF]];
  return 'M' + pts.map(([x, y]) => `${bx(x)},${by(y)}`).join(' L') + ' Z';
}
function slotPaths() {
  return [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([sx, sy]) => {
    const cx = sx * SLOT, cy = sy * SLOT, a = Math.atan2(sy, sx), w = 0.95, l = 8;
    const p = (u, v) => [cx + Math.cos(a) * u - Math.sin(a) * v, cy + Math.sin(a) * u + Math.cos(a) * v];
    const quad = [p(0, -w), p(l, -w), p(l, w), p(0, w)].map(([x, y]) => `${bx(x)},${by(y)}`).join(' L');
    return `<circle cx="${bx(cx)}" cy="${by(cy)}" r="${mm(SLOT_R)}" fill="#000"/><path d="M${quad} Z" fill="#000"/>`;
  }).join('');
}
function backSvg() {
  const gold = '#d7b25b', goldDark = '#a9843a', fet = '#0d0e10', silk = '#e9eaec';
  const pads = MOTOR_PADS.map(([v, side, axis]) => {
    const [x, y] = axis === 'x' ? [side * (HALF - 0.1), v] : [v, side * (HALF - 0.1)];
    return `<circle cx="${bx(x)}" cy="${by(y)}" r="${mm(1.3)}" fill="${gold}" stroke="${goldDark}" stroke-width="3"/><circle cx="${bx(x)}" cy="${by(y)}" r="${mm(0.45)}" fill="#1a1b1d"/>`;
  }).join('');
  // Battery: two half-hole pads on the edge, the ⊖ ⊕ marks above them, three large pads and a diode beside them.
  const battery = [[-10.76, '+'], [-6.02, '−']].map(([x, s]) => `<circle cx="${bx(x)}" cy="${by(-HALF)}" r="${mm(1.55)}" fill="${gold}" stroke="${goldDark}" stroke-width="3"/>`
    + `<circle cx="${bx(x)}" cy="${by(-15.6)}" r="${mm(0.75)}" fill="${silk}"/>`
    + `<text x="${bx(x)}" y="${(500 + 15.6 * PX + 0.42 * PX).toFixed(1)}" font-family="Helvetica, Arial" font-weight="bold" font-size="${mm(1.25)}" fill="#16181b" text-anchor="middle">${s}</text>`).join('')
    + [-4.2, -6.4, -8.6].map((x) => rect(x - 0.8, x + 0.8, -14.0, -10.7, '#c9a27a', 'rx="3"')).join('')
    + rect(-1.15, -2.05, -15.7, -12.4, fet, 'rx="3"') + rect(-1.15, -2.05, -12.9, -12.4, '#9ea2a8');
  const fets = FETS.map(([x, y]) => rect(x - 1.15, x + 1.15, y - 1.15, y + 1.15, fet, 'rx="4"')
    + rect(x - 0.9, x + 0.9, y - 1.45, y - 1.15, '#8c8f95')).join('');
  const leads = Object.values(CONNECTORS).flatMap((c) => c.pins.map(([, at]) => (c.open === '-y'
    ? rect(at - 0.42, at + 0.42, c.lead[0] - 0.15, c.lead[1] + 0.2, gold)
    : rect(c.lead[0] - (c.open === '+x' ? 0.2 : 0.15), c.lead[1] + (c.open === '-x' ? 0.2 : 0.15), at - 0.42, at + 0.42, gold)))).join('');
  // Passives as on the manual's back view: larger capacitors (tan ends) in columns, fine 0402 parts in clusters.
  const cap = (x, y, along = 'y') => (along === 'y'
    ? rect(x - 0.6, x + 0.6, y - 0.9, y + 0.9, '#c4b49a') + rect(x - 0.6, x + 0.6, y - 0.45, y + 0.45, '#5b5d61')
    : rect(x - 0.9, x + 0.9, y - 0.6, y + 0.6, '#c4b49a') + rect(x - 0.45, x + 0.45, y - 0.6, y + 0.6, '#5b5d61'));
  const caps = [[11.0, -1.4], [11.0, -4.9], [11.0, -7.9], [-8.8, 10.9], [-6.9, 10.9], [-10.6, 3.0], [-10.6, 0.4]].map(([x, y]) => cap(x, y))
    .concat([[9.1, -10.6], [5.8, -10.6], [2.5, -10.6], [-0.6, -10.6]].map(([x, y]) => cap(x, y, 'x'))).join('');
  const small = [];
  const part = (x, y, a = 'x') => small.push(a === 'x'
    ? rect(x - 0.5, x + 0.5, y - 0.25, y + 0.25, '#b8a98a') + rect(x - 0.2, x + 0.2, y - 0.25, y + 0.25, '#2a2b2e')
    : rect(x - 0.25, x + 0.25, y - 0.5, y + 0.5, '#b8a98a') + rect(x - 0.25, x + 0.25, y - 0.2, y + 0.2, '#2a2b2e'));
  for (const [x, y] of [[12.0, 12.6], [13.0, 11.3], [-14.6, 12.6], [-13.2, 13.9], [15.0, -10.4], [13.4, -11.6], [-13.6, -10.2], [-12.4, -12.2], [11.6, -14.4], [-15.0, 11.0], [3.0, 9.4], [4.8, 9.4], [6.6, 9.4], [-4.6, 9.3], [-6.2, 9.3], [10.6, 9.8], [9.2, -14.6], [6.2, -14.8]]) part(x, y);
  for (const [x, y] of [[10.9, 6.8], [10.9, 5.4], [10.9, 4.0], [-3.6, 11.3], [12.2, -9.6], [0.4, -12.6], [0.4, -14.4]]) part(x, y, 'y');
  const gaps = (x0, x1, y0, y1) => { const out = []; for (let y = y0; y <= y1 + 1e-6; y += 0.7) for (let x = x0; x <= x1 + 1e-6; x += 0.7) out.push(`<circle cx="${bx(x)}" cy="${by(y)}" r="${mm(0.13)}" fill="#3a3d42"/>`); return out.join(''); };
  const vias = gaps(-6.0, -3.2, 10.0, 11.4) + gaps(2.8, 5.0, 10.6, 11.4);
  const label = (x, y, text, size = 1.1, extra = '') => `<text x="${bx(x)}" y="${by(y)}" font-family="Helvetica, Arial" font-size="${mm(size)}" fill="${silk}" text-anchor="middle" ${extra}>${text}</text>`;
  const ring = (x, y, n) => `<circle cx="${bx(x)}" cy="${by(y)}" r="${mm(0.85)}" fill="none" stroke="${silk}" stroke-width="${mm(0.14)}"/>`
    + `<text x="${bx(x)}" y="${(500 - y * PX + 0.42 * PX).toFixed(1)}" font-family="Helvetica, Arial" font-weight="bold" font-size="${mm(1.15)}" fill="${silk}" text-anchor="middle">${n}</text>`;
  // Motor numbers sit at the corners between the motor pad groups (manual's back view).
  const numbers = ring(-11.6, 16.2, 4) + ring(-15.9, 11.8, 3) + ring(16.3, -11.7, 2) + ring(12.0, -16.0, 1);
  // Solder jumpers: SBUS on pad 6 (P6=SBUS) and the VTX pit mode switch (PIT / OFF), both near the camera connector.
  const jumper = (x, y, angle) => `<g transform="rotate(${angle} ${bx(x)} ${by(y)})">`
    + `<rect x="${(500 - x * PX - 0.75 * PX).toFixed(1)}" y="${(500 - y * PX - 0.45 * PX).toFixed(1)}" width="${mm(0.65)}" height="${mm(0.9)}" rx="6" fill="${gold}"/>`
    + `<rect x="${(500 - x * PX + 0.1 * PX).toFixed(1)}" y="${(500 - y * PX - 0.45 * PX).toFixed(1)}" width="${mm(0.65)}" height="${mm(0.9)}" rx="6" fill="${gold}"/></g>`;
  const jumpers = jumper(12.1, 16.1, -40) + jumper(16.1, 12.0, -55)
    + label(10.6, 14.6, 'P6=SBUS', 0.8, `transform="rotate(-90 ${bx(10.6)} ${by(14.6)})"`)
    + label(14.6, 11.2, 'PIT', 0.75, `transform="rotate(40 ${bx(14.6)} ${by(11.2)})"`) + label(15.3, 10.2, 'OFF', 0.75, `transform="rotate(40 ${bx(15.3)} ${by(10.2)})"`);
  // U.FL antenna socket and the thin antenna lead running down onto the centre board.
  const ufl = `<circle cx="${bx(2.2)}" cy="${by(15.1)}" r="${mm(0.95)}" fill="${gold}" stroke="${goldDark}" stroke-width="4"/>`
    + `<path d="M${bx(2.2)},${by(14.3)} C${bx(2.0)},${by(12.0)} ${bx(1.0)},${by(10.6)} ${bx(1.1)},${by(8.1)}" fill="none" stroke="#0b0c0d" stroke-width="${mm(0.55)}" stroke-linecap="round"/>`
    + `<path d="M${bx(2.2)},${by(14.3)} C${bx(2.0)},${by(12.0)} ${bx(1.0)},${by(10.6)} ${bx(1.1)},${by(8.1)}" fill="none" stroke="#4a4d52" stroke-width="${mm(0.14)}" stroke-linecap="round" transform="translate(-3 -2)"/>`;
  const marks = label(-1.0, 10.9, 'Oxbot', 1.0) + `<path d="M${bx(-10.4)},${by(-10.6)} L${bx(-11.9)},${by(-11.0)} L${bx(-10.8)},${by(-12.1)} Z" fill="${silk}"/>`
    + rect(-10.4, -11.2, 4.7, 10.2, '#d9dadc', 'rx="5"');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1000 1000">
<defs><mask id="board"><path d="${outlinePath()}" fill="#fff"/>${slotPaths()}</mask></defs>
<g mask="url(#board)"><path d="${outlinePath()}" fill="#16181b"/>
<path d="${outlinePath()}" fill="none" stroke="#2b2e33" stroke-width="10"/>
${vias}${fets}${caps}${small.join('')}${leads}${pads}${battery}${numbers}${jumpers}${ufl}${marks}</g></svg>`;
}
function moduleSvg() {
  const w = MODULE.x1 - MODULE.x0, h = MODULE.y1 - MODULE.y0, S = 40;
  const X = (x) => ((MODULE.x1 - x) * S).toFixed(1), Y = (y) => ((MODULE.y1 - y) * S).toFixed(1);
  const parts = [];
  for (let i = 0; i < 9; i++) for (const [x, side] of [[MODULE.x0 + 0.8, 1], [MODULE.x1 - 0.8, -1]]) {
    const y = MODULE.y0 + 1.6 + i * 1.7;
    parts.push(`<rect x="${X(x + 0.35 * side)}" y="${Y(y + 0.2)}" width="${(0.7 * S).toFixed(1)}" height="${(0.4 * S).toFixed(1)}" fill="#b9aa8b"/>`);
  }
  // Two columns of gold test pads down the middle.
  for (let i = 0; i < 12; i++) for (const x of [0.45, -0.85]) {
    const y = MODULE.y1 - 1.3 - i * 1.3;
    parts.push(`<rect x="${X(x + 0.35)}" y="${Y(y + 0.35)}" width="${(0.7 * S).toFixed(1)}" height="${(0.7 * S).toFixed(1)}" rx="4" fill="#d1ad5a"/>`);
  }
  // Rows of fine pads around the chips (the chips themselves are 3D boxes on top of this texture).
  const dots = (x0, x1, y, n) => { for (let i = 0; i < n; i++) parts.push(`<rect x="${X(x0 + (x1 - x0) * i / (n - 1) + 0.12)}" y="${Y(y + 0.2)}" width="${(0.24 * S).toFixed(1)}" height="${(0.4 * S).toFixed(1)}" fill="#8f9196"/>`); };
  for (const [x0, x1] of [[2.0, 6.7], [-6.6, -1.4]]) for (const y of [7.2, -8.5, 1.4, -1.9]) dots(x0, x1, y, 8);
  for (const [x0, x1] of [[-6.6, -1.4]]) for (const y of [-6.1, -6.8]) dots(x0, x1, y, 8);
  // Product sticker with a 2D code, over the lower-left chip as on the real board.
  const qx0 = 6.5, qy0 = -2.9, cell = 0.22;
  parts.push(`<rect x="${X(qx0 + 0.2)}" y="${Y(qy0 + 0.2)}" width="${(5.4 * S).toFixed(1)}" height="${(5.9 * S).toFixed(1)}" rx="10" fill="#f2f2f0"/>`);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const finder = (cx, cy) => parts.push(`<rect x="${X(cx)}" y="${Y(cy)}" width="${(7 * cell * S).toFixed(1)}" height="${(7 * cell * S).toFixed(1)}" fill="#111"/>`
    + `<rect x="${X(cx - cell)}" y="${Y(cy - cell)}" width="${(5 * cell * S).toFixed(1)}" height="${(5 * cell * S).toFixed(1)}" fill="#f2f2f0"/>`
    + `<rect x="${X(cx - 2 * cell)}" y="${Y(cy - 2 * cell)}" width="${(3 * cell * S).toFixed(1)}" height="${(3 * cell * S).toFixed(1)}" fill="#111"/>`);
  const n = 21, ox = qx0 - 0.4, oy = qy0 - 0.4;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if ((r < 8 && c < 8) || (r < 8 && c >= n - 8) || (r >= n - 8 && c < 8)) continue;
    if (rnd() < 0.48) parts.push(`<rect x="${X(ox - c * cell)}" y="${Y(oy - r * cell)}" width="${(cell * S + 0.5).toFixed(1)}" height="${(cell * S + 0.5).toFixed(1)}" fill="#111"/>`);
  }
  finder(ox, oy); finder(ox - (n - 7) * cell, oy); finder(ox, oy - (n - 7) * cell);
  // Antenna lead continuing from the U.FL socket down the middle of the centre board.
  parts.push(`<path d="M${X(1.1)},0 C${X(1.4)},${Y(2.0)} ${X(0.6)},${Y(-3.0)} ${X(0.9)},${Y(-7.4)}" fill="none" stroke="#0b0c0d" stroke-width="${(0.55 * S).toFixed(1)}" stroke-linecap="round"/>`
    + `<path d="M${X(1.1)},0 C${X(1.4)},${Y(2.0)} ${X(0.6)},${Y(-3.0)} ${X(0.9)},${Y(-7.4)}" fill="none" stroke="#4a4d52" stroke-width="${(0.14 * S).toFixed(1)}" transform="translate(-4 0)"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${(w * S).toFixed(0)}" height="${(h * S).toFixed(0)}" viewBox="0 0 ${(w * S).toFixed(0)} ${(h * S).toFixed(0)}">
<rect width="100%" height="100%" rx="20" fill="#1b1d21"/><rect x="6" y="6" width="${(w * S - 12).toFixed(0)}" height="${(h * S - 12).toFixed(0)}" rx="16" fill="none" stroke="#b9bcc2" stroke-width="5"/>
${parts.join('')}<text x="${X(-5.5)}" y="${Y(-8.0)}" font-family="Helvetica, Arial" font-size="38" fill="#e9eaec" text-anchor="middle">Oxbot</text></svg>`;
}
async function rasterise(name, svg) {
  const dir = join(here, 'aio45-back');
  writeFileSync(join(dir, `${name}.svg`), svg);
  const pw = await import('playwright').catch(() => null);
  if (!pw) {
    console.warn(`没装 Playwright，用已有的 aio45-back/${name}.png`);
    return readFileSync(join(dir, `${name}.png`));
  }
  const width = Number(svg.match(/width="(\d+)"/)[1]), height = Number(svg.match(/height="(\d+)"/)[1]);
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.setContent(`<body style="margin:0;background:transparent">${svg}</body>`);
    // 板子外面保持透明：贴图的材质用 alpha MASK。
    const png = await page.screenshot({ clip: { x: 0, y: 0, width, height }, omitBackground: true });
    writeFileSync(join(dir, `${name}.png`), png);
    return png;
  } finally {
    await browser.close();
  }
}

// ---- Meshes ---------------------------------------------------------------------------------------------------
const node3 = ([x, y, z]) => [-x / 1000, (z - 0.8) / 1000, y / 1000];   // board frame mm -> GLB node-local metres

function boxMesh(x0, x1, y0, y1, z0, z1) {
  const P = [], N = [], I = [];
  const face = (corners, n) => {
    const base = P.length / 3;
    for (const c of corners) { P.push(...node3(c)); N.push(...node3n(n)); }
    // keep counter-clockwise winding seen from outside in the node frame (the x flip mirrors it)
    I.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  face([[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], [0, 0, -1]);
  face([[x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1]], [0, 0, 1]);
  face([[x0, y0, z0], [x0, y0, z1], [x1, y0, z1], [x1, y0, z0]], [0, -1, 0]);
  face([[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], [0, 1, 0]);
  face([[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]], [-1, 0, 0]);
  face([[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]], [1, 0, 0]);
  fixWinding(P, N, I);
  const E = [];
  const c = (x, y, z) => node3([x, y, z]);
  for (const [a, b] of [[[x0, y0], [x1, y0]], [[x1, y0], [x1, y1]], [[x1, y1], [x0, y1]], [[x0, y1], [x0, y0]]]) {
    E.push(...c(a[0], a[1], z0), ...c(b[0], b[1], z0), ...c(a[0], a[1], z1), ...c(b[0], b[1], z1));
  }
  for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) E.push(...c(x, y, z0), ...c(x, y, z1));
  return { P, N, I, E };
}
function node3n([x, y, z]) { return [-x, z, y]; }
/** Make every triangle face along its vertex normal (front side out). */
function fixWinding(P, N, I) {
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t], I[t + 1], I[t + 2]];
    const v = (i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
    const [A, B, C] = [v(a), v(b), v(c)];
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], w = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    if (n[0] * N[a * 3] + n[1] * N[a * 3 + 1] + n[2] * N[a * 3 + 2] < 0) { I[t + 1] = c; I[t + 2] = b; }
  }
}
function merge(meshes) {
  const out = { P: [], N: [], I: [], E: [] };
  for (const m of meshes) { const base = out.P.length / 3; out.P.push(...m.P); out.N.push(...m.N); out.I.push(...m.I.map((i) => i + base)); out.E.push(...m.E); }
  return out;
}
/** A textured rectangle facing down (-z), image drawn as seen from below. */
function downQuad(x0, x1, y0, y1, z) {
  const corners = [[x1, y1, z], [x0, y1, z], [x0, y0, z], [x1, y0, z]];   // image top-left, top-right, bottom-right, bottom-left
  const P = corners.flatMap(node3), N = corners.flatMap(() => node3n([0, 0, -1])), UV = [0, 0, 1, 0, 1, 1, 0, 1], I = [0, 1, 2, 0, 2, 3];
  fixWinding(P, N, I);
  return { P, N, UV, I };
}

function backMeshes() {
  const m = MODULE, z1 = -m.gap, z0 = -m.gap - m.t;
  const solids = { dark: [], chip: [], white: [], recess: [], metal: [] };
  solids.dark.push(boxMesh(m.x0, m.x1, m.y0, m.y1, z0, z1));
  for (const [x, y] of [[m.x0 + 0.6, m.y0 + 0.6], [m.x1 - 0.6, m.y0 + 0.6], [m.x0 + 0.6, m.y1 - 0.6], [m.x1 - 0.6, m.y1 - 0.6]])
    solids.dark.push(boxMesh(x - 0.5, x + 0.5, y - 0.5, y + 0.5, z1, 0));
  for (const [x0, x1, y0, y1] of CHIPS) solids.chip.push(boxMesh(x0, x1, y0, y1, z0 - CHIP_T, z0));
  solids.metal.push(boxMesh(UFL[0], UFL[1], UFL[2], UFL[3], -0.6, 0));
  for (const c of Object.values(CONNECTORS)) {
    solids.white.push(boxMesh(c.x0, c.x1, c.y0, c.y1, -c.h, 0));
    const r = 0.5, inset = 0.45, z = [-c.h + 0.45, -0.45];
    if (c.open === '-x') solids.recess.push(boxMesh(c.x0 - 0.02, c.x0 + r, c.y0 + inset, c.y1 - inset, ...z));
    if (c.open === '+x') solids.recess.push(boxMesh(c.x1 - r, c.x1 + 0.02, c.y0 + inset, c.y1 - inset, ...z));
    if (c.open === '-y') solids.recess.push(boxMesh(c.x0 + inset, c.x1 - inset, c.y0 - 0.02, c.y0 + r, ...z));
    for (const [, at] of c.pins) {
      if (c.open === '-y') solids.metal.push(boxMesh(at - 0.22, at + 0.22, c.lead[0] - 0.1, c.lead[1], -0.28, 0));
      else solids.metal.push(boxMesh(c.lead[0] - (c.open === '+x' ? 0 : 0.1), c.lead[1] + (c.open === '+x' ? 0.1 : 0), at - 0.22, at + 0.22, -0.28, 0));
    }
  }
  return Object.fromEntries(Object.entries(solids).map(([k, v]) => [k, merge(v)]));
}

// ---- GLB patching -----------------------------------------------------------------------------------------------
function readGlb(path) {
  const f = readFileSync(path);
  const jl = f.readUInt32LE(12);
  const json = JSON.parse(f.subarray(20, 20 + jl).toString());
  const bl = f.readUInt32LE(20 + jl);
  return { json, bin: Buffer.from(f.subarray(28 + jl, 28 + jl + bl)) };
}
function writeGlb(path, json, bin) {
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const b = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + js.length + 8 + b.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(js.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(b.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  writeFileSync(path, Buffer.concat([head, jh, js, bh, b]));
}

async function patch(inPath, outPath) {
  await MeshoptDecoder.ready;
  const { json: g, bin: original } = readGlb(inPath);
  let bin = original;
  const decode = (accessorIndex) => {
    const a = g.accessors[accessorIndex], bv = g.bufferViews[a.bufferView], ext = bv.extensions?.EXT_meshopt_compression;
    let data, stride;
    if (ext) {
      data = new Uint8Array(ext.count * ext.byteStride);
      MeshoptDecoder.decodeGltfBuffer(data, ext.count, ext.byteStride, original.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength), ext.mode, ext.filter);
      stride = ext.byteStride;
    } else {
      data = original.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength); stride = bv.byteStride;
    }
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type];
    const size = { 5126: 4, 5125: 4, 5123: 2, 5121: 1 }[a.componentType];
    const read = { 5126: (o) => buf.readFloatLE(o), 5125: (o) => buf.readUInt32LE(o), 5123: (o) => buf.readUInt16LE(o), 5121: (o) => buf.readUInt8(o) }[a.componentType];
    stride ??= comps * size;
    const out = [];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < comps; k++) out.push(read((a.byteOffset ?? 0) + i * stride + k * size));
    return out;
  };
  const addView = (buffer, target) => {
    const pad = (4 - (bin.length % 4)) % 4;
    bin = Buffer.concat([bin, Buffer.alloc(pad), buffer]);
    g.bufferViews.push({ buffer: 0, byteOffset: bin.length - buffer.length, byteLength: buffer.length, ...(target ? { target } : {}) });
    return g.bufferViews.length - 1;
  };
  const addFloats = (values, type) => {
    const n = { VEC2: 2, VEC3: 3 }[type];
    const view = addView(Buffer.from(new Float32Array(values).buffer), 34962);
    const min = [], max = [];
    for (let k = 0; k < n; k++) { const col = values.filter((_, i) => i % n === k); min.push(Math.min(...col)); max.push(Math.max(...col)); }
    g.accessors.push({ bufferView: view, componentType: 5126, count: values.length / n, type, ...(type === 'VEC3' ? { min, max } : {}) });
    return g.accessors.length - 1;
  };
  const addIndices = (values) => {
    const big = Math.max(...values) > 65535;
    const view = addView(Buffer.from((big ? new Uint32Array(values) : new Uint16Array(values)).buffer), 34963);
    g.accessors.push({ bufferView: view, componentType: big ? 5125 : 5123, count: values.length, type: 'SCALAR' });
    return g.accessors.length - 1;
  };
  const material = (name) => {
    const i = g.materials.findIndex((m) => m.name === name);
    if (i < 0) throw new Error(`no material ${name}`);
    return i;
  };
  const addTextureMaterial = (name, png) => {
    const view = addView(png);
    g.images.push({ bufferView: view, mimeType: 'image/png' });
    g.textures.push({ source: g.images.length - 1, sampler: 0 });
    g.materials.push({ name, pbrMetallicRoughness: { baseColorTexture: { index: g.textures.length - 1 }, metallicFactor: 0, roughnessFactor: 0.75 }, alphaMode: 'MASK' });
    return g.materials.length - 1;
  };

  const node = g.nodes.find((n) => n.extras?.id === 'MCUAIO45');
  const mesh = g.meshes[node.mesh];
  if (mesh.extras?.aio45Back) throw new Error('this GLB already has the detailed AIO45 back');
  const under = -0.8 / 1000 + 1e-7;   // node-local y of the PCB underside

  // 1. Drop the old rough underside boxes (all their triangles lie on or below the underside).
  const dark = mesh.primitives.find((p) => g.materials[p.material].name === 'aio45-#16181B');
  const pos = decode(dark.attributes.POSITION), idx = decode(dark.indices);
  const kept = [];
  for (let t = 0; t < idx.length; t += 3) {
    const ys = [idx[t], idx[t + 1], idx[t + 2]].map((i) => pos[i * 3 + 1]);
    if (Math.max(...ys) > under) kept.push(idx[t], idx[t + 1], idx[t + 2]);
  }
  dark.indices = addIndices(kept);
  // 2. ... and their outline edges (segments on or below the underside that are not on the board outline).
  const edge = mesh.primitives.find((p) => p.mode === 1);
  const ep = decode(edge.attributes.POSITION), keptEdges = [];
  for (let i = 0; i < ep.length; i += 6) {
    const a = ep.slice(i, i + 3), b = ep.slice(i + 3, i + 6);
    const low = a[1] <= under && b[1] <= under;
    const mx = Math.abs((a[0] + b[0]) / 2) * 1000, mz = Math.abs((a[2] + b[2]) / 2) * 1000;
    const onOutline = mx > HALF - 0.3 || mz > HALF - 0.3 || mx + mz > 2 * HALF - CUT - 0.3 || Math.hypot(mx - SLOT, mz - SLOT) < SLOT_R + 0.3
      || Math.abs(mx - mz) < 1.3 && mx > SLOT;                       // slot throats run towards the corners
    if (!low || onOutline) keptEdges.push(...a, ...b);
  }
  // 3. The detailed back.
  const solids = backMeshes();
  for (const [kind, matName] of [['dark', 'aio45-#16181B'], ['chip', 'aio45-#101114'], ['white', 'aio45-#ECEDEF'], ['recess', 'aio45-#101114'], ['metal', 'aio45-#C9CCD1']]) {
    const m = solids[kind];
    mesh.primitives.push({ attributes: { POSITION: addFloats(m.P, 'VEC3'), NORMAL: addFloats(m.N, 'VEC3') }, indices: addIndices(m.I), material: material(matName) });
    if (kind !== 'recess') keptEdges.push(...m.E);
  }
  edge.attributes = { POSITION: addFloats(keptEdges, 'VEC3') };
  const back = downQuad(-SPAN / 2, SPAN / 2, -SPAN / 2, SPAN / 2, -0.02);
  mesh.primitives.push({ attributes: { POSITION: addFloats(back.P, 'VEC3'), NORMAL: addFloats(back.N, 'VEC3'), TEXCOORD_0: addFloats(back.UV, 'VEC2') }, indices: addIndices(back.I), material: addTextureMaterial('aio45-back.png', await rasterise('aio45-back', backSvg())) });
  const inner = downQuad(MODULE.x0, MODULE.x1, MODULE.y0, MODULE.y1, -MODULE.gap - MODULE.t - 0.02);
  mesh.primitives.push({ attributes: { POSITION: addFloats(inner.P, 'VEC3'), NORMAL: addFloats(inner.N, 'VEC3'), TEXCOORD_0: addFloats(inner.UV, 'VEC2') }, indices: addIndices(inner.I), material: addTextureMaterial('aio45-back-inner.png', await rasterise('aio45-back-inner', moduleSvg())) });
  mesh.extras = { ...(mesh.extras ?? {}), aio45Back: 'assembly-tutorial/tools/aio45_back.mjs' };

  g.buffers[0].byteLength = bin.length + ((4 - (bin.length % 4)) % 4);
  writeGlb(outPath, g, bin);
  console.log(`AIO45 back: ${idx.length / 3 - kept.length / 3} old underside triangles removed, ${mesh.primitives.length} primitives, ${outPath}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath || !outPath) { console.error('用法：node assembly-tutorial/tools/aio45_back.mjs <输入.glb> <输出.glb>'); process.exit(2); }
  await patch(inPath, outPath);
}
