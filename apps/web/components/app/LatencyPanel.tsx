'use client';

import { useEffect, useRef, useState } from 'react';
import type { BatchDTO, OrderTraceDTO } from '@/lib/dto';
import { formatMs } from '@/lib/format';
import styles from './LatencyPanel.module.css';

/** The per-path summary the latency benchmark writes (`results/latency.json`); read defensively. */
export interface LatencyResult {
  n?: number;
  window?: { fromSec: number; toSec: number };
  paths?: Partial<Record<PathKey, { n: number; p50Ms: number; p95Ms: number; resolutionMs?: number }>>;
  lasna?: { seenToClearBlocks?: { p50: number; p95: number } };
}

type PathKey = 'base-solo' | 'base-netted' | 'unichain-solo' | 'unichain-netted';

const PATHS: { key: PathKey; label: string }[] = [
  { key: 'base-solo', label: 'Base, alone in its batch' },
  { key: 'base-netted', label: 'Base, netted with Unichain' },
  { key: 'unichain-solo', label: 'Unichain, alone in its batch' },
  { key: 'unichain-netted', label: 'Unichain, netted with Base' },
];

const BIN_MS = 500;
const HEIGHT = 168;
const PAD = { top: 12, right: 8, bottom: 26, left: 28 };

interface Bin {
  fromMs: number;
  base: number;
  unichain: number;
}

/** Fills whose every leg was found, once each. */
function liveFills(batches: BatchDTO[] | undefined): OrderTraceDTO[] {
  const seen = new Set<string>();
  const out: OrderTraceDTO[] = [];
  for (const b of batches ?? []) {
    for (const o of b.orders) {
      const key = `${o.chain}-${o.orderId}`;
      if (o.latencyMs === undefined || seen.has(key)) continue;
      seen.add(key);
      out.push(o);
    }
  }
  return out;
}

function binsOf(fills: OrderTraceDTO[]): Bin[] {
  const maxMs = Math.max(4000, ...fills.map((f) => f.latencyMs ?? 0));
  const count = Math.ceil((maxMs + 1) / BIN_MS);
  const bins: Bin[] = Array.from({ length: count }, (_, i) => ({ fromMs: i * BIN_MS, base: 0, unichain: 0 }));
  for (const f of fills) bins[Math.floor((f.latencyMs ?? 0) / BIN_MS)][f.chain]++;
  return bins;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : undefined;
};

/** A column segment with rounded top corners and a square foot. */
function topRounded(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

function binLabel(b: Bin): string {
  return `${(b.fromMs / 1000).toFixed(1)} to ${((b.fromMs + BIN_MS) / 1000).toFixed(1)} s`;
}

function Histogram({ fills }: { fills: OrderTraceDTO[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const bins = binsOf(fills);
  const yMax = Math.max(2, ...bins.map((b) => b.base + b.unichain));
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const slot = plotW / bins.length;
  const barW = Math.max(4, Math.min(24, slot - 4));
  const y = (v: number) => PAD.top + plotH - (v / yMax) * plotH;
  const yTicks = Array.from(new Set([0, Math.round(yMax / 2), yMax]));
  const shown = hover !== null ? bins[hover] : undefined;

  return (
    <div className={styles.chart}>
      <div className={styles.legend}>
        <span className={styles.key}>
          <span className={styles.swatch} data-chain="base" /> Base Sepolia
        </span>
        <span className={styles.key}>
          <span className={styles.swatch} data-chain="unichain" /> Unichain Sepolia
        </span>
        <span className={styles.readout} aria-live="polite">
          {shown ? (
            <>
              <strong className="num">{shown.base + shown.unichain}</strong> {binLabel(shown)}: {shown.base} Base,{' '}
              {shown.unichain} Unichain
            </>
          ) : (
            'Point at a column for its counts'
          )}
        </span>
      </div>
      <div ref={wrap} className={styles.plot}>
        <svg width={width} height={HEIGHT} role="group" aria-label="Order-to-fill latency of recent live fills, in half-second bins">
          {yTicks.map((t) => (
            <g key={t} aria-hidden="true">
              <line className={styles.gridline} x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} />
              <text className={styles.tick} x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                {t}
              </text>
            </g>
          ))}
          {bins.map((b, i) => {
            const x = PAD.left + i * slot + (slot - barW) / 2;
            const baseTop = y(b.base);
            const uniTop = y(b.base + b.unichain);
            const gap = b.base > 0 && b.unichain > 0 ? 2 : 0;
            return (
              <g key={b.fromMs}>
                {b.base > 0 ? (
                  b.unichain > 0 ? (
                    <rect className={styles.base} x={x} y={baseTop} width={barW} height={y(0) - baseTop} aria-hidden="true" />
                  ) : (
                    <path className={styles.base} d={topRounded(x, baseTop, barW, y(0) - baseTop, 4)} aria-hidden="true" />
                  )
                ) : null}
                {b.unichain > 0 ? (
                  <path className={styles.uni} d={topRounded(x, uniTop, barW, baseTop - uniTop - gap, 4)} aria-hidden="true" />
                ) : null}
                {b.fromMs % 1000 === 0 ? (
                  <text className={styles.tick} x={PAD.left + i * slot} y={HEIGHT - 8} textAnchor="middle" aria-hidden="true">
                    {b.fromMs / 1000} s
                  </text>
                ) : null}
                <rect
                  className={styles.hit}
                  x={PAD.left + i * slot}
                  y={PAD.top}
                  width={slot}
                  height={plotH}
                  tabIndex={0}
                  role="img"
                  aria-label={`${binLabel(b)}: ${b.base} Base, ${b.unichain} Unichain`}
                  onPointerEnter={() => setHover(i)}
                  onPointerLeave={() => setHover(null)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                  data-hover={hover === i ? '' : undefined}
                />
              </g>
            );
          })}
          <line aria-hidden="true" className={styles.axis} x1={PAD.left} x2={width - PAD.right} y1={y(0)} y2={y(0)} />
        </svg>
      </div>
      <details className={styles.table}>
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Order to fill</th>
              <th scope="col">Base</th>
              <th scope="col">Unichain</th>
            </tr>
          </thead>
          <tbody>
            {bins
              .filter((b) => b.base + b.unichain > 0)
              .map((b) => (
                <tr key={b.fromMs}>
                  <td>{binLabel(b)}</td>
                  <td className="num">{b.base}</td>
                  <td className="num">{b.unichain}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/** Latency: the benchmark's per-path figures when measured, and the recent live fills as they land. */
export function LatencyPanel({ result, batches }: { result: LatencyResult | null; batches?: BatchDTO[] }) {
  const fills = liveFills(batches);
  const mid = median(fills.map((f) => f.latencyMs!));
  return (
    <section className={styles.section} aria-labelledby="latency-title">
      <h2 id="latency-title" className={styles.title}>
        Latency
      </h2>
      <div className={styles.grid}>
        <div className={styles.measured}>
          <h3 className={styles.sub}>Measured, per path</h3>
          {result?.paths ? (
            <table className={styles.pathTable}>
              <thead>
                <tr>
                  <th scope="col">Path</th>
                  <th scope="col">n</th>
                  <th scope="col">p50</th>
                  <th scope="col">p95</th>
                </tr>
              </thead>
              <tbody>
                {PATHS.map(({ key, label }) => {
                  const p = result.paths?.[key];
                  return (
                    <tr key={key}>
                      <th scope="row">{label}</th>
                      <td className="num">{p ? p.n : '—'}</td>
                      <td className="num">{p ? formatMs(p.p50Ms) : '—'}</td>
                      <td className="num">{p ? formatMs(p.p95Ms) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className={styles.notMeasured} data-testid="latency-not-measured">
              Not measured yet. The latency benchmark writes order-to-fill p50 and p95 for each path here once it has run;
              until then the recent live fills are all there is.
            </p>
          )}
          <p className={styles.method}>
            Order to fill is the settle block time minus the order block time on the order&apos;s own chain: to 200 ms on
            Base, to the second on Unichain. A fill always lands in a later block than its order, so a keeper trading
            one chain is faster at raw latency; Gemel spends that time to clear both chains at one price.
          </p>
        </div>
        <div className={styles.live}>
          <h3 className={styles.sub}>
            Recent live fills{' '}
            <span className={styles.count}>
              {fills.length ? `${fills.length}, median ${formatMs(mid!)}` : batches ? 'none in the recent batches' : 'reading…'}
            </span>
          </h3>
          {fills.length ? <Histogram fills={fills} /> : null}
        </div>
      </div>
    </section>
  );
}
