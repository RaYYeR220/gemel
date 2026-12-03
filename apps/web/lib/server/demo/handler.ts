import 'server-only';
import { QuoteUnusable, type ChainKey, type MoveTrace } from '@gemel/sdk';
import { DEMO_ACTIONS, moveDTO, type DemoAction, type DemoButtonDTO, type DemoStatusDTO, type DrainRefusalDTO } from '@/lib/dto';
import { cached, forget } from '@/lib/server/cache';
import { getGemel } from '@/lib/server/gemel';
import {
  chainOfAction,
  controlAvailability,
  planAction,
  runBurst,
  runControl,
  runDrain,
  runSwap,
  type ControlAvailability,
  type RunDeps,
} from './actions.ts';
import { evaluateGuard, guardInput, type GuardInput } from './guard.ts';
import { Limiter, ORDERS_PER_ACTION, demoConfig, type DemoConfig } from './limits.ts';
import { Busy, NonceKeeper, SignerMissing, demoConfigured, demoNonces, getDemoSigner, type DemoSigner } from './signer.ts';

export interface DemoDeps {
  config: DemoConfig;
  limiter: Limiter;
  configured: () => boolean;
  signer: () => DemoSigner;
  nonces: () => NonceKeeper;
  guardInput: (chain: ChainKey | 'both') => Promise<GuardInput | undefined>;
  lastMove: () => Promise<MoveTrace | undefined>;
  control: () => ControlAvailability;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  spent: (chain: ChainKey) => void;
  /** Server-side record of a failed click; never handed the key, and never anything but a name and a short reason. */
  log: (line: string) => void;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** An error's name and first line, with anything key-shaped masked: enough for a server log, never for a response. */
export function redact(err: unknown): string {
  const line = err instanceof Error ? `${err.name}: ${err.message.split('\n')[0]}` : 'unknown error';
  return line.replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, (m) => `${m.slice(0, 6)}…`).slice(0, 200);
}

let limiter: Limiter | undefined;

export function defaultDeps(): DemoDeps {
  const config = demoConfig();
  return {
    config,
    limiter: (limiter ??= new Limiter(config)),
    configured: () => demoConfigured(),
    signer: getDemoSigner,
    nonces: demoNonces,
    guardInput,
    lastMove: async () => {
      const r = await cached('moves:10', 2000, () => getGemel().inventoryMoves(10));
      return r.value.find((m) => m.asset === 'gETH') ?? r.value[0];
    },
    control: () => controlAvailability(),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    spent: (chain) => forget(`demo:holdings:${chain}`),
    log: (line) => console.error(line),
  };
}

export const isDemoAction = (a: string): a is DemoAction => (DEMO_ACTIONS as readonly string[]).includes(a);

/**
 * One click: limits, the service guard, the action's plan (a drain over its cap answers 409 here), the guard again
 * for the signer's funds, then the click is counted and the orders sent. Nothing is signed before every check passes.
 */
export async function handleDemo(action: DemoAction, ip: string, d: DemoDeps): Promise<Response> {
  if (!d.configured()) return json(503, { error: 'not-configured' });
  const orders = ORDERS_PER_ACTION[action];
  const limited = (nowMs: number) => {
    const r = d.limiter.check(ip, nowMs, orders);
    return r.ok ? undefined : json(429, { error: 'rate-limited', reason: r.reason, retryAfterSec: r.retryAfterSec }, { 'Retry-After': String(r.retryAfterSec) });
  };
  const early = limited(d.now());
  if (early) return early;

  let control: ControlAvailability | undefined;
  if (action === 'control') {
    control = d.control();
    if (!control.ok) return json(503, { error: 'not-deployed', note: control.note });
  }

  const chain = chainOfAction(action);
  const input = await d.guardInput(chain);
  if (!input) return json(503, { error: 'refused', reason: 'stale' });
  const service = evaluateGuard(input, chain, []);
  if (!service.ok) return json(503, { error: 'refused', reason: service.reason });

  const plan = planAction(action, input, d.config);
  if (plan.kind === 'drain-refused') {
    const last = await d.lastMove().catch(() => undefined);
    const body: DrainRefusalDTO = { ...plan.body, ...(last ? { lastMove: moveDTO(last) } : {}) };
    return json(409, body);
  }
  if (plan.kind !== 'control') {
    const funds = evaluateGuard(input, chain, plan.spend);
    if (!funds.ok) return json(503, { error: 'refused', reason: funds.reason });
  }

  // Checked again with no await before the commit, so clicks arriving meanwhile cannot slip past the limits.
  const now = d.now();
  const late = limited(now);
  if (late) return late;
  d.limiter.commit(ip, now, orders);

  const run: RunDeps = { signer: d.signer(), nonces: d.nonces(), now: d.now, sleep: d.sleep, spent: d.spent };
  try {
    switch (plan.kind) {
      case 'swap':
        return json(200, await runSwap(run, action as 'swap-base' | 'swap-unichain', plan.chain, plan.side));
      case 'burst': {
        const result = await runBurst(run, plan.buyChain);
        if (result.orders.length === 0) return json(502, { error: 'send-failed', note: result.note });
        return json(200, result);
      }
      case 'drain':
        return json(200, await runDrain(run, plan.sizing.amountIn));
      case 'control': {
        if (!control?.ok) return json(503, { error: 'not-deployed' });
        return json(200, { action, orders: [], control: await runControl(control.port) });
      }
    }
  } catch (err) {
    if (err instanceof Busy) {
      return json(503, { error: 'busy', retryAfterSec: err.retryAfterSec }, { 'Retry-After': String(err.retryAfterSec) });
    }
    if (err instanceof SignerMissing) return json(503, { error: 'not-configured' });
    d.log(`demo ${action} failed: ${redact(err)}`);
    if (err instanceof QuoteUnusable) return json(503, { error: 'refused', reason: 'stale' });
    return json(502, { error: 'send-failed' });
  }
}

/** Every button's state for the panel, from the same checks a click runs (nothing is signed). */
export async function demoButtons(d: DemoDeps): Promise<DemoStatusDTO> {
  const limits = {
    perMinute: d.config.perMinute,
    perDay: d.config.perDay,
    dailyCap: d.config.dailyCap,
    ordersToday: d.limiter.ordersToday(d.now()),
    capUsdc: d.config.drainMaxUsdc.toString(),
  };
  const control = d.control();
  const controlButton: DemoButtonDTO = control.ok ? { ok: true } : { ok: false, reason: 'not-deployed', note: control.note };
  const all = (b: DemoButtonDTO) =>
    Object.fromEntries(DEMO_ACTIONS.map((a) => [a, a === 'control' ? controlButton : b])) as Record<DemoAction, DemoButtonDTO>;
  if (!d.configured()) return { configured: false, buttons: all({ ok: false, reason: 'not-configured' }), limits, asOfMs: d.now() };

  const input = await d.guardInput('both');
  if (!input) return { configured: true, buttons: all({ ok: false, reason: 'stale' }), limits, asOfMs: d.now() };
  const buttons = {} as Record<DemoAction, DemoButtonDTO>;
  for (const action of DEMO_ACTIONS) {
    if (action === 'control') {
      buttons.control = controlButton;
      continue;
    }
    const chain = chainOfAction(action);
    const service = evaluateGuard(input, chain, []);
    if (!service.ok) {
      buttons[action] = { ok: false, reason: service.reason };
      continue;
    }
    const plan = planAction(action, input, d.config);
    if (plan.kind === 'drain-refused') {
      const need = plan.body.needUsdc;
      const limitedBy = need === undefined || BigInt(need) > d.config.drainMaxUsdc ? 'cap' : 'signer';
      buttons[action] = {
        ok: true,
        ...(plan.body.error === 'drain-not-needed' ? { notNeeded: true } : { overCap: true, limitedBy }),
        ...(need ? { needUsdc: need } : {}),
      };
      continue;
    }
    const funds = plan.kind === 'control' ? { ok: true as const } : evaluateGuard(input, chain, plan.spend);
    const b: DemoButtonDTO = funds.ok ? { ok: true } : { ok: false, reason: funds.reason };
    if (plan.kind === 'swap') b.side = plan.side;
    if (plan.kind === 'burst') b.buyChain = plan.buyChain;
    if (plan.kind === 'drain') b.needUsdc = plan.sizing.amountIn.toString();
    buttons[action] = b;
  }
  let signer: DemoStatusDTO['signer'];
  try {
    signer = d.signer().address;
  } catch {
    signer = undefined;
  }
  return { configured: true, ...(signer ? { signer } : {}), buttons, limits, asOfMs: d.now() };
}
