// The gemel ring, drawn in canvas 2D from dots: two hoops on one hinge axis (Y). Hoop 0 is Base Sepolia, hoop 1
// Unichain Sepolia; they meet at the top joint (the clasp, where a batch is priced) and at the bottom joint. Each
// hoop is a torus of halftone dots lit from the upper left and added together, so where they cross they glow.

export const R = 1.6;
export const TUBE = 0.12;

export interface Torus {
  n: number;
  pos: Float32Array;
  nor: Float32Array;
  seed: Float32Array;
}

export function torus(nu: number, nv: number): Torus {
  const n = nu * nv;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const seed = new Float32Array(n);
  let k = 0;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const u = ((i + (j % 2) * 0.5) / nu) * Math.PI * 2;
      const v = (j / nv) * Math.PI * 2;
      const cr = R + TUBE * Math.cos(v);
      pos[k * 3] = cr * Math.cos(u);
      pos[k * 3 + 1] = cr * Math.sin(u);
      pos[k * 3 + 2] = TUBE * Math.sin(v);
      nor[k * 3] = Math.cos(v) * Math.cos(u);
      nor[k * 3 + 1] = Math.cos(v) * Math.sin(u);
      nor[k * 3 + 2] = Math.sin(v);
      const s = Math.sin(i * 12.9898 + j * 78.233) * 43758.5453;
      seed[k++] = s - Math.floor(s);
    }
  }
  return { n, pos, nor, seed };
}

/** Where the object sits and how it is turned. */
export interface View {
  /** Centre on the canvas, css px. */
  cx: number;
  cy: number;
  /** Hoop radius on screen at the hinge depth, css px. */
  rpx: number;
  /** Camera distance in hoop units; larger is flatter. */
  dist: number;
  pitch: number;
  yaw: number;
}

const L = (() => {
  const v = [-0.5, 0.65, 0.75];
  const m = Math.hypot(v[0], v[1], v[2]);
  return v.map((x) => x / m);
})();

/** A point in hoop `s`'s plane (ring angle psi, radius rr), the hoops swung apart by `hinge`, on screen. */
export function project(view: View, s: 0 | 1, psi: number, rr: number, hinge: number, out: number[] = [0, 0, 1]): number[] {
  return projectXYZ(view, s, rr * Math.cos(psi), rr * Math.sin(psi), 0, hinge, out);
}

export function projectXYZ(view: View, s: 0 | 1, x: number, y: number, z: number, hinge: number, out: number[] = [0, 0, 1]): number[] {
  const th = view.yaw + (s === 0 ? hinge : -hinge);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  const x1 = x * ct + z * st;
  const z1 = -x * st + z * ct;
  const cp = Math.cos(view.pitch);
  const sp = Math.sin(view.pitch);
  const y2 = y * cp - z1 * sp;
  const z2 = y * sp + z1 * cp;
  const k = (view.rpx / R) * (view.dist / (view.dist - z2));
  out[0] = view.cx + x1 * k;
  out[1] = view.cy - y2 * k;
  out[2] = view.dist / (view.dist - z2);
  return out;
}

const LEVELS = 12;
let scratch: { x: Float32Array; y: Float32Array; r: Float32Array; lv: Uint8Array; idx: Uint32Array; cnt: Uint32Array } | null = null;

function ensure(n: number) {
  if (!scratch || scratch.x.length < n) {
    scratch = {
      x: new Float32Array(n),
      y: new Float32Array(n),
      r: new Float32Array(n),
      lv: new Uint8Array(n),
      idx: new Uint32Array(n),
      cnt: new Uint32Array(LEVELS + 1),
    };
  }
  return scratch;
}

/**
 * Draws one hoop's dots, additively. `tone` is the hoop's rgb; `glow` (0..1) brightens it at a seal; `dot` scales
 * the dot size (1 = the hero's reference size); `now` drives a faint shimmer.
 */
export function drawHoop(
  ctx: CanvasRenderingContext2D,
  t: Torus,
  view: View,
  s: 0 | 1,
  hinge: number,
  tone: [number, number, number],
  glow: number,
  dot: number,
  now: number,
): void {
  const sc = ensure(t.n);
  const th = view.yaw + (s === 0 ? hinge : -hinge);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  const cp = Math.cos(view.pitch);
  const sp = Math.sin(view.pitch);
  const base = (view.rpx / R) * view.dist;
  const px = 2.2 * dot * (view.rpx / 260);
  sc.cnt.fill(0);
  for (let k = 0; k < t.n; k++) {
    const x = t.pos[k * 3];
    const y = t.pos[k * 3 + 1];
    const z = t.pos[k * 3 + 2];
    const x1 = x * ct + z * st;
    const z1 = -x * st + z * ct;
    const y2 = y * cp - z1 * sp;
    const z2 = y * sp + z1 * cp;
    const nx = t.nor[k * 3];
    const ny = t.nor[k * 3 + 1];
    const nz = t.nor[k * 3 + 2];
    const nx1 = nx * ct + nz * st;
    const nz1 = -nx * st + nz * ct;
    const ny2 = ny * cp - nz1 * sp;
    const nz2 = ny * sp + nz1 * cp;
    const l = Math.max(0, nx1 * L[0] + ny2 * L[1] + nz2 * L[2]);
    const rim = Math.pow(1 - Math.abs(nz2), 3);
    const sh = 0.5 + 0.5 * Math.sin(now * 0.0011 + t.seed[k] * 6.2831);
    const size = 0.3 + 0.7 * Math.pow(l, 1.2) + 0.1 * sh;
    const a = Math.min(1, 0.28 + 0.72 * l + 0.2 * rim) * 0.92;
    const bright = 0.5 + 0.62 * l + 0.3 * glow;
    const depth = view.dist - z2;
    const k2 = base / depth;
    sc.x[k] = view.cx + x1 * k2;
    sc.y[k] = view.cy - y2 * k2;
    sc.r[k] = Math.max(0.35, px * size * (view.dist / depth));
    const lv = Math.min(LEVELS - 1, Math.floor(Math.min(1, a * bright) * LEVELS));
    sc.lv[k] = lv;
    sc.cnt[lv + 1]++;
  }
  for (let i = 1; i <= LEVELS; i++) sc.cnt[i] += sc.cnt[i - 1];
  const start = sc.cnt.slice(0, LEVELS);
  const fill = start.slice();
  for (let k = 0; k < t.n; k++) sc.idx[fill[sc.lv[k]]++] = k;
  const [r, g, b] = tone;
  ctx.fillStyle = `rgb(${r},${g},${b})`;
  for (let lv = 0; lv < LEVELS; lv++) {
    const from = start[lv];
    const to = lv + 1 < LEVELS ? start[lv + 1] : t.n;
    if (to <= from) continue;
    ctx.globalAlpha = (lv + 0.5) / LEVELS;
    ctx.beginPath();
    for (let q = from; q < to; q++) {
      const k = sc.idx[q];
      const rr = sc.r[k];
      ctx.moveTo(sc.x[k] + rr, sc.y[k]);
      ctx.arc(sc.x[k], sc.y[k], rr, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

export const hex = (h: string): [number, number, number] => {
  const v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};

export const clamp = (v: number, a = 0, b = 1): number => Math.min(b, Math.max(a, v));

/** cubic-bezier(x1, y1, x2, y2) as an easing function of t in 0..1. */
export function bezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  return (t: number) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let u = t;
    for (let i = 0; i < 8; i++) {
      const x = ((ax * u + bx) * u + cx) * u - t;
      const d = (3 * ax * u + 2 * bx) * u + cx;
      if (Math.abs(x) < 1e-5 || !d) break;
      u = clamp(u - x / d);
    }
    return ((ay * u + by) * u + cy) * u;
  };
}

/** The page's entrance curve, and a symmetric one for travel along a hoop. */
export const easeOut = bezier(0.16, 1, 0.3, 1);
export const easeInOut = bezier(0.65, 0, 0.35, 1);
