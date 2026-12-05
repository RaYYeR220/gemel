// A small gemel ring that batches a real order stream every `dtMs`: orders arrive on their own chain's hoop, wait, and
// at each batch glide into the clasp together. Drawn twice side by side (1 s and 7 s) on the same arrivals.
import type { Arrival } from '@/lib/landing';
import { R, clamp, drawHoop, easeInOut, easeOut, hex, project, torus, type View } from './rings';

const TONE: [number, number, number][] = [hex('#f2f4f7'), hex('#6f7782')];
const BEAD = ['#f4f6f8', '#9aa2ad'];
const ACCENT = '#8fd0ff';
const GLIDE = 380;
const HINGE = 0.72;
const DEG = Math.PI / 180;
const geo = torus(180, 9);

export class OmniRing {
  private ctx: CanvasRenderingContext2D;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private view: View = { cx: 0, cy: 0, rpx: 100, dist: 11, pitch: -0.44, yaw: 0.1 };
  private lastWaiting = -1;

  constructor(
    private canvas: HTMLCanvasElement,
    private arrivals: Arrival[],
    private lengthMs: number,
    private dtMs: number,
    private onWaiting: (n: number) => void,
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    this.ctx = ctx;
    this.layout();
  }

  layout(): void {
    const r = this.canvas.getBoundingClientRect();
    this.W = r.width;
    this.H = r.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.W * this.dpr);
    this.canvas.height = Math.round(this.H * this.dpr);
    this.view.cx = this.W / 2;
    this.view.cy = this.H / 2 + 6;
    this.view.rpx = Math.min(this.W * 0.34, this.H * 0.38);
  }

  private sealOf(t: number): number {
    return Math.ceil((t + 1) / this.dtMs) * this.dtMs;
  }

  /** Draws the stream at `tw` ms into the window; `sway` turns the slow drift on. */
  draw(tw: number, now: number, sway: boolean): void {
    const { ctx, view } = this;
    view.yaw = 0.1 + (sway ? 0.06 * Math.sin(now / 8000) : 0);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);
    const sinceSeal = tw % this.dtMs;
    const glow = clamp(1 - sinceSeal / 600) * 0.7;

    const pa = project(view, 0, Math.PI / 2, R + 0.28, 0);
    const pb = project(view, 0, -Math.PI / 2, R + 0.28, 0);
    ctx.strokeStyle = 'rgba(236,238,241,0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pa[0], pa[1]);
    ctx.lineTo(pb[0], pb[1]);
    ctx.stroke();

    ctx.globalCompositeOperation = 'lighter';
    for (const s of [0, 1] as const) drawHoop(ctx, geo, view, s, HINGE, TONE[s], glow, 1.15, sway ? now : 0);
    ctx.globalCompositeOperation = 'source-over';

    const scale = clamp(view.rpx / 110, 0.7, 1.2);
    const rank = [0, 0];
    let waiting = 0;
    const p = [0, 0, 1];
    for (const a of this.arrivals) {
      const seal = this.sealOf(a.t);
      // a bead is on its hoop from its arrival to its batch, then glides into the clasp
      let since: number | null = null;
      if (tw >= a.t && tw < seal) since = -1;
      else if (tw >= seal && tw < seal + GLIDE) since = tw - seal;
      else if (seal >= this.lengthMs && tw < seal - this.lengthMs + GLIDE && seal - this.lengthMs <= tw) since = tw - (seal - this.lengthMs);
      if (since === null) continue;
      const c = a.chain === 'base' ? 0 : 1;
      const j = rank[c]++;
      const home = c === 0 ? (142 + j * 11) * DEG : (38 - j * 11) * DEG;
      let psi = home;
      let alpha = clamp((tw - a.t) / 300);
      if (since >= 0) {
        const q = easeInOut(clamp(since / GLIDE));
        psi = home + (Math.PI / 2 - home) * q;
        alpha = 1 - clamp((since / GLIDE - 0.7) / 0.3);
      } else waiting++;
      project(view, c, psi, R, HINGE, p);
      const d = 6.5 * scale;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      if (a.buy) {
        ctx.arc(p[0], p[1], d / 2, 0, Math.PI * 2);
        ctx.fillStyle = BEAD[c];
        ctx.fill();
      } else {
        ctx.arc(p[0], p[1], d / 2 - 0.6, 0, Math.PI * 2);
        ctx.strokeStyle = BEAD[c];
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // the clasp seals each batch
    const cl = project(view, 0, Math.PI / 2, R, 0);
    ctx.beginPath();
    ctx.arc(cl[0], cl[1], 2.6, 0, Math.PI * 2);
    ctx.fillStyle = ACCENT;
    ctx.globalAlpha = 0.35 + 0.65 * clamp(1 - sinceSeal / 700);
    ctx.fill();
    if (sway && sinceSeal < 700) {
      ctx.beginPath();
      ctx.arc(cl[0], cl[1], 3 + 16 * easeOut(sinceSeal / 700), 0, Math.PI * 2);
      ctx.strokeStyle = ACCENT;
      ctx.globalAlpha = 1 - sinceSeal / 700;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    if (waiting !== this.lastWaiting) {
      this.lastWaiting = waiting;
      this.onWaiting(waiting);
    }
  }
}
