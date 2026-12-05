// The hero object: one real batch at a time, step by step. Orders appear as beads on their own chain's hoop, glide to
// the clasp while the hoops swing shut into one ring, the buys and sells meet and the netted part cancels, what is
// left touches the curve, the one price is stamped over the clasp, and the fills glide back to their own chains,
// where each callback lands with a fine pulse. An inventory move, when one followed the batch, crosses from one hoop
// to the other. Between batches the ring drifts; the viewer can drag it round.
import type { PlayBatch, PlayMove, PlayOrder } from '@/lib/heroModel';
import { R, clamp, drawHoop, easeInOut, easeOut, hex, project, projectXYZ, torus, type View } from './rings';

export interface HeroEls {
  hero: HTMLElement;
  stage: HTMLElement;
  canvas: HTMLCanvasElement;
  tags: [HTMLElement, HTMLElement];
  stamp: HTMLElement;
  stampCap: HTMLElement;
  stampPrice: HTMLElement;
  stampSub: HTMLElement;
  moveTags: [HTMLElement, HTMLElement];
  tip: HTMLElement;
  pin: HTMLElement;
  summary: HTMLElement;
}

export interface HeroClasses {
  accent: string;
  roll: string;
  on: string;
}

export type Source = 'live' | 'recorded';

// One batch, in ms from its start.
const T = {
  inAt: 60,
  inSpread: 620,
  inLen: 420,
  shutAt: 1050,
  shutLen: 760,
  travelAt: 1050,
  travelLen: 760,
  stagger: 18,
  mergeAt: 1900,
  cancelAt: 1980,
  cancelLen: 520,
  stampAt: 2260,
  curveAt: 2500,
  curveLen: 720,
  openAt: 2960,
  openLen: 760,
  fillAt: 3040,
  fillLen: 900,
  fillStagger: 40,
  pulseLen: 720,
  fadeAt: 5000,
  fadeLen: 420,
  end: 5500,
  moveLen: 3100,
};

const TONE: [number, number, number][] = [hex('#f2f4f7'), hex('#6f7782')];
const BEAD = ['#f4f6f8', '#b3bac4'];
const ACCENT = '#8fd0ff';
const OPEN = 0.72;
const PSI_CLASP = Math.PI / 2;
const DEG = Math.PI / 180;

const beadPx = (usd: number, scale: number): number => clamp(5 + 11 * Math.sqrt(Math.max(0, usd)), 5, 20) * scale;

/** Ring angle of an order's bead: Base rides the lower left of its hoop, Unichain the lower right, first arrivals nearest the clasp. */
function psiOf(o: PlayOrder, n: number): number {
  const step = Math.min(12, 60 / Math.max(1, n)) * DEG;
  return o.chain === 0 ? 196 * DEG + o.rank * step : -16 * DEG - o.rank * step;
}

const fmtSec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export class GemelHero {
  private ctx: CanvasRenderingContext2D;
  private geo = torus(240, 11);
  private view: View = { cx: 0, cy: 0, rpx: 240, dist: 11, pitch: -0.44, yaw: 0 };
  private W = 0;
  private H = 0;
  private dpr = 1;
  private beadScale = 1;
  private tagR = R + 0.5;
  private batches: PlayBatch[] = [];
  private moves: PlayMove[] = [];
  private source: Source = 'recorded';
  private idx = -1;
  private cur: PlayBatch | null = null;
  private curMoves: PlayMove[] = [];
  private pendingNew: string | null = null;
  private seen = new Set<string>();
  private t0 = 0;
  private frozenAt: number | null = null;
  private raf = 0;
  private running = false;
  private yawU = 0;
  private pitchU = 0;
  private tiltX = 0;
  private tiltY = 0;
  private tiltTX = 0;
  private tiltTY = 0;
  private dragging: { x: number; y: number } | null = null;
  private mouse: [number, number] | null = null;
  private hover: { o: PlayOrder; x: number; y: number } | null = null;
  private shownPrice: string | null = null;
  private shownBatch: string | null = null;
  private tagText = ['', ''];
  private lastSummary = '';
  private visible: { o: PlayOrder; x: number; y: number }[] = [];
  private off: (() => void)[] = [];

  constructor(
    private els: HeroEls,
    private cls: HeroClasses,
    private reduced: boolean,
  ) {
    const ctx = els.canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    this.ctx = ctx;
    this.bind();
    this.layout();
  }

  setData(batches: PlayBatch[], moves: PlayMove[], source: Source): void {
    const fresh = batches.filter((b) => !this.seen.has(b.id));
    const sourceChanged = source !== this.source;
    this.batches = batches;
    this.moves = moves;
    this.source = source;
    for (const b of batches) this.seen.add(b.id);
    if (!batches.length) return;
    if (this.reduced) {
      this.drawStatic();
      return;
    }
    if (sourceChanged || !this.cur) {
      // Start a few batches from the end so the newest arrive soon, with the price before them already stamped.
      this.idx = Math.max(-1, batches.length - 7);
      const before = batches[Math.max(0, this.idx)];
      if (!this.shownBatch) {
        this.setStamp(before, true);
        this.shownBatch = before.id;
      }
      if (!this.cur) this.next(performance.now());
      return;
    }
    if (fresh.length && this.idx >= 0) this.pendingNew = fresh[0].id;
  }

  start(): void {
    if (this.reduced || this.running) return;
    this.running = true;
    const tick = (now: number) => {
      if (!this.running) return;
      this.frame(now);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  destroy(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
    for (const f of this.off) f();
  }

  layout(): void {
    const { hero, stage, canvas } = this.els;
    const hr = hero.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    this.W = hr.width;
    this.H = hr.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(this.W * this.dpr);
    canvas.height = Math.round(this.H * this.dpr);
    canvas.style.width = `${this.W}px`;
    canvas.style.height = `${this.H}px`;
    const mobile = this.W < 900;
    this.view.cx = sr.left - hr.left + sr.width / 2;
    this.view.cy = sr.top - hr.top + sr.height / 2 + (mobile ? 46 : 10);
    this.view.rpx = Math.min(sr.width * (mobile ? 0.33 : 0.4), sr.height * 0.4);
    this.tagR = mobile ? R + 0.38 : R + 0.5;
    this.beadScale = clamp(this.view.rpx / 250, 0.72, 1.12);
    hero.style.setProperty('--ox', `${((this.view.cx / Math.max(1, this.W)) * 100).toFixed(1)}%`);
    if (this.reduced) this.drawStatic();
  }

  private bind(): void {
    const { canvas, hero } = this.els;
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement | Window, ev: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      el.addEventListener(ev, fn as EventListener);
      this.off.push(() => el.removeEventListener(ev, fn as EventListener));
    };
    on(canvas, 'pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      this.dragging = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
      canvas.dataset.drag = '1';
    });
    on(canvas, 'pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.mouse = [e.clientX - r.left, e.clientY - r.top];
      if (this.dragging) {
        const dx = e.clientX - this.dragging.x;
        const dy = e.clientY - this.dragging.y;
        this.dragging = { x: e.clientX, y: e.clientY };
        this.yawU += dx * 0.006;
        this.pitchU = clamp(this.pitchU + dy * 0.004, -0.6, 0.5);
      }
      if (this.reduced) this.drawStatic();
    });
    const up = () => {
      this.dragging = null;
      delete canvas.dataset.drag;
    };
    on(canvas, 'pointerup', up);
    on(canvas, 'pointercancel', up);
    on(canvas, 'pointerleave', () => {
      this.mouse = null;
    });
    on(hero, 'pointermove', (e) => {
      const r = hero.getBoundingClientRect();
      this.tiltTX = ((e.clientX - r.left) / r.width - 0.5) * 2;
      this.tiltTY = ((e.clientY - r.top) / r.height - 0.5) * 2;
    });
    on(hero, 'pointerleave', () => {
      this.tiltTX = 0;
      this.tiltTY = 0;
    });
  }

  // ---------- sequencing ----------

  private next(now: number): void {
    // Moves that followed the batch just played come first (a gETH and a USDC move can cross at once).
    if (this.cur && !this.curMoves.length) {
      const mv = this.moves.filter((m) => m.afterBatchId === this.cur!.id).slice(0, 2);
      if (mv.length) {
        this.curMoves = mv;
        this.t0 = now - T.end;
        return;
      }
    }
    const wasMoving = this.curMoves.length > 0;
    this.curMoves = [];
    if (!this.batches.length) return;
    let i: number;
    if (this.pendingNew) {
      i = this.batches.findIndex((b) => b.id === this.pendingNew);
      this.pendingNew = null;
      if (i < 0) i = (this.idx + 1) % this.batches.length;
    } else {
      i = (this.idx + 1) % this.batches.length;
      // Once per pass, when no move followed any batch shown here, the latest move, labelled as the last one.
      if (i === 0 && this.idx >= 0 && !wasMoving && !this.moves.some((m) => this.isAttached(m))) {
        const last = this.moves[this.moves.length - 1];
        const prev = this.moves[this.moves.length - 2];
        if (last) {
          this.cur = null;
          const together =
            prev?.landedAtMs !== undefined && last.landedAtMs !== undefined && Math.abs(last.landedAtMs - prev.landedAtMs) < 20_000;
          this.curMoves = together ? [prev, last] : [last];
          this.idx = this.batches.length - 1;
          this.t0 = now - T.end;
          return;
        }
      }
    }
    this.idx = i;
    this.cur = this.batches[i];
    this.t0 = now;
  }

  private isAttached(m: PlayMove): boolean {
    return m.afterBatchId !== undefined && this.batches.some((b) => b.id === m.afterBatchId);
  }

  private batchLen(): number {
    return T.end + (this.curMoves.length ? T.moveLen : 0);
  }

  // ---------- drawing ----------

  private orient(now: number, still: boolean): void {
    if (!this.dragging) {
      this.yawU *= 0.985;
      this.pitchU *= 0.985;
    }
    this.tiltX += (this.tiltTX - this.tiltX) * 0.04;
    this.tiltY += (this.tiltTY - this.tiltY) * 0.04;
    const sway = still ? 0 : 1;
    this.view.pitch = -0.44 + this.pitchU + 0.03 * Math.sin(now / 7000) * sway + this.tiltY * 0.045;
    this.view.yaw = 0.12 * Math.sin(now / 9000) * sway + this.yawU + this.tiltX * 0.07;
  }

  private hingeAt(tb: number, now: number): number {
    const open = OPEN + 0.03 * Math.sin(now / 2600);
    if (!this.cur) return open;
    if (tb < T.shutAt) return open;
    if (tb < T.openAt) return open * (1 - easeOut((tb - T.shutAt) / T.shutLen));
    return open * easeOut((tb - T.openAt) / T.openLen);
  }

  private frame(now: number): void {
    if (document.hidden) return;
    if (this.hover) {
      if (this.frozenAt === null) this.frozenAt = now;
    } else if (this.frozenAt !== null) {
      this.t0 += now - this.frozenAt;
      this.frozenAt = null;
    }
    let tb = (this.frozenAt ?? now) - this.t0;
    if ((this.cur || this.curMoves.length) && tb >= this.batchLen()) {
      this.next(now);
      tb = now - this.t0;
    }
    this.orient(now, false);
    this.draw(tb, now, false);
  }

  /** The sealed batch, still: price stamped, fills home, the hoops open. */
  private drawStatic(): void {
    const withBoth = [...this.batches].reverse().find((b) => b.counts[0] > 0 && b.counts[1] > 0);
    this.cur = withBoth ?? this.batches[this.batches.length - 1] ?? null;
    this.curMoves = [];
    this.orient(0, true);
    this.draw(T.fadeAt - 10, 0, true);
  }

  private draw(tb: number, now: number, still: boolean): void {
    const { ctx, view, cur } = this;
    const al = this.hingeAt(tb, now);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.W, this.H);

    const shut = cur && tb >= T.shutAt && tb < T.openAt + 200 ? 1 - clamp(al / 0.08) : 0;
    const glow = cur && tb >= T.stampAt && tb < T.openAt ? 1 - clamp((tb - T.stampAt - 250) / 700) : 0;

    // the hinge pin: the one pool on Reactive, through both joints
    const pa = project(view, 0, PSI_CLASP, R + 0.3, 0);
    const pb = project(view, 0, -PSI_CLASP, R + 0.3, 0);
    const curveFlash = cur && cur.curveUsd > 0.0005 ? clamp(1 - Math.abs(tb - (T.curveAt + T.curveLen * 0.55)) / 420) : 0;
    ctx.strokeStyle = `rgba(236,238,241,${0.12 + 0.18 * curveFlash})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pa[0], pa[1]);
    ctx.lineTo(pb[0], pb[1]);
    ctx.stroke();

    ctx.globalCompositeOperation = 'lighter';
    for (const s of [0, 1] as const) {
      const tone = TONE[s].map((c, i) => Math.round(c + (TONE[0][i] - c) * glow * 0.5)) as [number, number, number];
      drawHoop(ctx, this.geo, view, s, al, tone, glow, 0.82, still ? 0 : now);
    }
    ctx.globalCompositeOperation = 'source-over';

    this.visible = [];
    if (cur) this.drawBatch(cur, tb, al, still);
    for (let k = 0; k < 2; k++) {
      const m = this.curMoves[k];
      if (m && tb >= T.end) this.drawMove(m, tb - T.end, this.els.moveTags[k], k);
      else this.els.moveTags[k].style.opacity = '0';
    }

    // the clasp: where the batch is priced
    const c = project(view, 0, PSI_CLASP, R, 0);
    const stamped = cur && tb >= T.stampAt;
    ctx.beginPath();
    ctx.arc(c[0], c[1], 3.2, 0, Math.PI * 2);
    ctx.fillStyle = stamped && tb < T.end ? ACCENT : 'rgba(236,238,241,0.5)';
    ctx.globalAlpha = stamped && tb < T.end ? 1 : 0.6 + 0.4 * shut;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (cur && !still && tb >= T.stampAt && tb < T.stampAt + 800) {
      const p = (tb - T.stampAt) / 800;
      ctx.beginPath();
      ctx.arc(c[0], c[1], 4 + 26 * easeOut(p), 0, Math.PI * 2);
      ctx.strokeStyle = ACCENT;
      ctx.globalAlpha = 1 - p;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    this.overlays(tb, al, still);
  }

  private bead(x: number, y: number, d: number, buy: boolean, color: string, alpha: number): void {
    const { ctx } = this;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    if (buy) {
      ctx.arc(x, y, d / 2, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.arc(x, y, Math.max(1.5, d / 2 - 0.7), 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private drawBatch(b: PlayBatch, tb: number, al: number, still: boolean): void {
    const { view, ctx } = this;
    const sc = this.beadScale;
    const per = [b.counts[0], b.counts[1]];
    const p = [0, 0, 1];

    // 1. orders arrive on their own hoop, then glide to the clasp
    if (tb < T.mergeAt) {
      for (const o of b.orders) {
        const tIn = T.inAt + o.arr * T.inSpread;
        if (tb < tIn) continue;
        const ein = easeOut((tb - tIn) / T.inLen);
        const home = psiOf(o, per[o.chain]);
        let psi = home;
        let rr = R + 0.22 * (1 - ein);
        if (tb >= T.travelAt) {
          const q = clamp((tb - T.travelAt - o.rank * T.stagger) / T.travelLen);
          psi = home + (PSI_CLASP - home) * easeInOut(q);
          rr = R;
        }
        project(view, o.chain, psi, rr, al, p);
        const d = beadPx(o.usd, sc);
        this.bead(p[0], p[1], d, o.buy, BEAD[o.chain], ein);
        this.visible.push({ o, x: p[0], y: p[1] });
      }
    }

    // 2. at the clasp the buys and the sells meet; the netted part cancels, the rest touches the curve
    if (tb >= T.mergeAt && tb < T.curveAt + T.curveLen) {
      const q = clamp((tb - T.cancelAt) / T.cancelLen);
      const e = easeInOut(q);
      const net = b.nettedUsd;
      const sides: [boolean, number][] = [
        [true, b.buyUsd],
        [false, b.sellUsd],
      ];
      for (const [buy, usd] of sides) {
        if (usd <= 0) continue;
        const left = Math.max(0, usd - net);
        const size = usd - (usd - left) * e;
        const gap = 0.16 * (1 - e) + 0.03;
        let x = buy ? -gap : gap;
        let y = R;
        let a = 1;
        if (tb >= T.curveAt) {
          if (left < 0.0005) continue;
          const c = clamp((tb - T.curveAt) / T.curveLen);
          x *= 1 - easeOut(c);
          y = R - 0.55 * easeInOut(c);
          a = 1 - clamp((c - 0.55) / 0.45);
        } else if (left < 0.0005 && q >= 1) continue;
        projectXYZ(view, 0, x, y, 0, 0, p);
        const d = beadPx(size, sc) * 1.25;
        this.bead(p[0], p[1], d, buy, '#e9ecf0', a * (size <= 0.0005 ? 0 : 1));
      }
      // the cancel: a hairline flash where the two sides met
      if (net > 0.0005 && tb >= T.cancelAt + T.cancelLen * 0.55 && tb < T.cancelAt + T.cancelLen + 420) {
        const f = clamp((tb - T.cancelAt - T.cancelLen * 0.55) / 620);
        projectXYZ(view, 0, 0, R, 0, 0, p);
        ctx.beginPath();
        ctx.moveTo(p[0] - 14 - 10 * f, p[1]);
        ctx.lineTo(p[0] + 14 + 10 * f, p[1]);
        ctx.strokeStyle = '#eceef1';
        ctx.globalAlpha = 0.7 * (1 - f);
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // 3. fills glide back along each hoop to their own chain; the callback lands with a pulse
    if (tb >= T.fillAt) {
      const fade = 1 - clamp((tb - T.fadeAt) / T.fadeLen);
      for (const o of b.orders) {
        const start = T.fillAt + o.rank * T.fillStagger + o.chain * 30;
        if (tb < start) continue;
        const q = clamp((tb - start) / T.fillLen);
        const home = psiOf(o, per[o.chain]);
        const psi = PSI_CLASP + (home - PSI_CLASP) * easeInOut(q);
        project(view, o.chain, psi, R, al, p);
        const d = beadPx(o.usd, sc) * (o.outcome === 'filled' ? 1 : 0.8);
        this.bead(p[0], p[1], d, o.buy, BEAD[o.chain], fade * (o.outcome === 'filled' ? 1 : 0.55));
        if (fade > 0) this.visible.push({ o, x: p[0], y: p[1] });
        const landed = tb - start - T.fillLen;
        if (!still && landed >= 0 && landed < T.pulseLen) {
          const k = landed / T.pulseLen;
          ctx.beginPath();
          ctx.arc(p[0], p[1], d / 2 + 2 + 14 * easeOut(k), 0, Math.PI * 2);
          ctx.strokeStyle = BEAD[o.chain];
          ctx.globalAlpha = 0.75 * (1 - k);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    }
  }

  private drawMove(m: PlayMove, tm0: number, tag: HTMLElement, k: number): void {
    const { view, ctx } = this;
    // the bead leaves the outer side of one hoop and crosses the ring's open middle to the other; a second move
    // starts a beat later and crosses a little lower, so the two never meet
    const tm = tm0 - k * 420;
    if (tm < 0) {
      tag.style.opacity = '0';
      return;
    }
    const q = easeInOut(clamp(tm / 2000));
    const al = OPEN + 0.03 * Math.sin(performance.now() / 2600);
    const lift = (k === 0 ? 14 : -14) * DEG;
    const side = (c: 0 | 1) => (c === 0 ? Math.PI - lift : lift);
    const a0 = project(view, m.from, side(m.from), R, al, [0, 0, 1]);
    const a1 = project(view, m.to, side(m.to), R, al, [0, 0, 1]);
    const bow = (k === 0 ? -1 : 1) * 18 * Math.sin(Math.PI * q);
    const p = [a0[0] + (a1[0] - a0[0]) * q, a0[1] + (a1[1] - a0[1]) * q + bow, 1];
    const a = clamp(tm / 250) * (1 - clamp((tm - 2250) / 300));
    // the path it has crossed, as a fine dotted trail
    ctx.globalAlpha = a * 0.5;
    ctx.strokeStyle = '#eceef1';
    ctx.lineWidth = 1;
    ctx.setLineDash([1.5, 4]);
    ctx.beginPath();
    for (let i = 0; i <= 24; i++) {
      const u = (q * i) / 24;
      const x = a0[0] + (a1[0] - a0[0]) * u;
      const y = a0[1] + (a1[1] - a0[1]) * u + (k === 0 ? -1 : 1) * 18 * Math.sin(Math.PI * u);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = a;
    ctx.beginPath();
    ctx.arc(p[0], p[1], 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#eceef1';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(p[0], p[1], 7.5, 0, Math.PI * 2);
    ctx.strokeStyle = '#eceef1';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    const key = `move:${m.id}`;
    if (tag.dataset.key !== key) {
      tag.dataset.key = key;
      const how = m.asset === 'gETH' ? 'gETH teleport' : 'USDC over CCTP';
      const route = `${m.from === 0 ? 'Base' : 'Unichain'} → ${m.to === 0 ? 'Base' : 'Unichain'}`;
      const standalone = !m.afterBatchId || !this.batches.some((b) => b.id === m.afterBatchId);
      const b = tag.querySelector('b');
      const span = tag.querySelector('span');
      if (b) b.textContent = `${standalone ? 'Last inventory move: ' : 'Inventory move: '}${how}`;
      if (span) span.textContent = `${route} · ${m.amountText}${m.ms !== undefined ? ` · landed in ${fmtSec(m.ms)}` : ''}`;
    }
    // the label rides the bead through the open middle: above it for the first move, below for the second
    tag.style.textAlign = 'center';
    tag.style.transform = `translate(${p[0]}px,${p[1]}px) translate(-50%, ${k === 0 ? 'calc(-100% - 14px)' : '14px'})`;
    tag.style.opacity = String(a);
  }

  // ---------- overlays ----------

  private overlays(tb: number, al: number, still: boolean): void {
    const { view, cur, els } = this;
    const p = [0, 0, 1];
    // chain tags ride their hoops
    for (const s of [0, 1] as const) {
      project(view, s, s === 0 ? Math.PI * 1.3 : -Math.PI * 0.3, this.tagR, al, p);
      els.tags[s].style.transform = `translate(${p[0]}px,${p[1]}px) translate(${s === 0 ? '-100%' : '0'},-50%)`;
      let line: string;
      let price = false;
      if (!cur) line = '';
      else if (tb < T.stampAt) {
        const n = cur.orders.filter((o) => o.chain === s && tb >= T.inAt + o.arr * T.inSpread).length;
        line = n ? `${n} order${n === 1 ? '' : 's'} in` : tb > T.inAt + T.inSpread ? 'no orders' : '';
      } else if (cur.counts[s] === 0) line = 'no orders';
      else {
        price = true;
        const paid = cur.paidMs[s];
        const landedAll = tb >= T.fillAt + T.fillLen + cur.counts[s] * T.fillStagger + 60;
        line = `${cur.priceText}${landedAll && paid !== undefined ? `|paid in ${fmtSec(paid)}` : ''}`;
      }
      const key = `${price ? 'p' : 'n'}${line}`;
      if (this.tagText[s] !== key) {
        this.tagText[s] = key;
        const spans = els.tags[s].querySelectorAll('span');
        const [a, b] = line.split('|');
        spans[0].textContent = a || ' ';
        spans[0].classList.toggle(this.cls.accent, price);
        spans[1].textContent = b ?? '';
      }
    }
    // the price stamp over the clasp
    project(view, 0, PSI_CLASP, R + 0.3, 0, p);
    els.stamp.style.transform = `translate(${p[0]}px,${p[1]}px) translate(-50%,-100%) translateY(-12px)`;
    if (cur && tb >= T.stampAt && this.shownBatch !== cur.id) {
      this.setStamp(cur, still);
      this.shownBatch = cur.id;
    }
    // the pin's foot: where the one pool lives
    project(view, 0, -PSI_CLASP, R + 0.42, 0, p);
    els.pin.style.transform = `translate(${p[0]}px,${p[1]}px) translate(-50%,0)`;
    this.hoverTip();
  }

  private setStamp(b: PlayBatch, still: boolean): void {
    const { stampCap, stampPrice, stampSub, summary } = this.els;
    const prev = this.shownPrice ?? '';
    const next = b.priceText;
    stampPrice.textContent = '';
    for (let i = 0; i < next.length; i++) {
      const ch = document.createElement('i');
      ch.textContent = next[i];
      if (!still && (prev.length !== next.length || prev[i] !== next[i])) {
        ch.className = this.cls.roll;
        ch.style.animationDelay = `${i * 22}ms`;
      }
      stampPrice.appendChild(ch);
    }
    this.shownPrice = next;
    const blocks = b.blocks !== undefined ? ` · ${b.blocks} Lasna block${b.blocks === 1 ? '' : 's'}` : '';
    stampCap.textContent = `${this.source === 'recorded' ? 'replay · ' : ''}batch #${b.id}${blocks}`;
    const usd = (x: number) => (x >= 0.01 ? x.toFixed(2) : x.toFixed(4));
    const netted = b.nettedUsd >= 0.00005;
    const curve = b.curveUsd >= 0.00005;
    stampSub.textContent =
      netted && curve
        ? `${usd(b.nettedUsd)} USDC netted · ${usd(b.curveUsd)} to the curve`
        : netted
          ? `${usd(b.nettedUsd)} USDC netted, none to the curve`
          : `${usd(b.curveUsd)} USDC to the curve`;
    const text = `Batch ${b.id}: ${b.counts[0]} order${b.counts[0] === 1 ? '' : 's'} from Base Sepolia and ${b.counts[1]} from Unichain Sepolia, cleared together at ${b.priceText} USDC per gETH.`;
    if (text !== this.lastSummary) {
      this.lastSummary = text;
      summary.textContent = text;
    }
    this.els.hero.dataset.batch = b.id;
  }

  private hoverTip(): void {
    const { tip, canvas } = this.els;
    let best: { o: PlayOrder; x: number; y: number } | null = null;
    if (this.mouse && !this.dragging) {
      let dist = 16;
      for (const v of this.visible) {
        const d = Math.hypot(v.x - this.mouse[0], v.y - this.mouse[1]);
        if (d < dist) {
          dist = d;
          best = v;
        }
      }
    }
    this.hover = best;
    if (best) canvas.dataset.bead = '1';
    else delete canvas.dataset.bead;
    if (!best || !this.cur) {
      tip.classList.remove(this.cls.on);
      return;
    }
    const { o } = best;
    const key = `${this.cur.id}:${o.chain}:${o.orderId}`;
    if (tip.dataset.key !== key) {
      tip.dataset.key = key;
      tip.replaceChildren();
      const head = document.createElement('b');
      head.textContent = `${o.chain === 0 ? 'Base Sepolia' : 'Unichain Sepolia'} · order #${o.orderId} · ${o.buy ? 'buy' : 'sell'}`;
      const body = document.createElement('div');
      const lines = [
        o.outcome === 'filled' ? `${o.inText} → ${o.outText}` : `${o.inText} · ${o.outcome}`,
        `batch #${this.cur.id} at ${this.cur.priceText}`,
        o.latencyMs !== undefined ? `paid ${fmtSec(o.latencyMs)} after the order` : '',
      ].filter(Boolean);
      for (const l of lines) {
        const d = document.createElement('div');
        d.textContent = l;
        body.appendChild(d);
      }
      tip.append(head, body);
    }
    const left = Math.min(best.x + 16, this.W - 270);
    tip.style.transform = `translate(${left}px,${best.y + 14}px)`;
    tip.classList.add(this.cls.on);
  }
}
