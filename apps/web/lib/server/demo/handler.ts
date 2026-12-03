import 'server-only';
import { QuoteUnusable, type ChainKey, type MoveTrace } from '@gemel/sdk';
import { DEMO_ACTIONS, moveDTO, type DemoAction, type DemoButtonDTO, type DemoResultDTO, type DemoStatusDTO, type DrainRefusalDTO } from '@/lib/dto';
import { cached, forget } from '@/lib/server/cache';
import { getGemel } from '@/lib/server/gemel';
import {
  FundsShort,
  FundsUnread,
  InFlight,
  SentNoOrder,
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

/**
 * How long a click waits for its receipts, counted from its arrival: the signer lock's wait comes out of it. With the
 * reads and signing around it, a click answers well inside the route's 30 s.
 */
export const RECEIPT_BUDGET_MS = 18_000;
/** How long the guard's reads may take before the click is refused as stale. */
export const GUARD_READ_MS = 8_000;

export interface DemoDeps {
  config: DemoConfig;
  limiter: Limiter;
  configured: () => boolean;
  signer: () => DemoSigner;
  nonces: () => NonceKeeper;
  inFlight: InFlight;
  guardInput: (chain: ChainKey | 'both') => Promise<GuardInput | undefined>;
  lastMove: () => Promise<MoveTrace | undefined>;
  control: () => ControlAvailability;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Resolves after `ms` of real time (never holds the process open). */
  timeout: (ms: number) => Promise<void>;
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

const realTimeout = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    (t as { unref?: () => void }).unref?.();
  });

let limiter: Limiter | undefined;
let inFlight: InFlight | undefined;

export function defaultDeps(): DemoDeps {
  const config = demoConfig();
  return {
    config,
    limiter: (limiter ??= new Limiter(config)),
    configured: () => demoConfigured(),
    signer: getDemoSigner,
    nonces: demoNonces,
    inFlight: (inFlight ??= new InFlight()),
    guardInput,
    lastMove: async () => {
      const r = await cached('moves:10', 2000, () => getGemel().inventoryMoves(10));
      return r.value.find((m) => m.asset === 'gETH') ?? r.value[0];
    },
    control: () => controlAvailability(),
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    timeout: realTimeout,
    spent: (chain) => forget(`demo:holdings:${chain}`),
    log: (line) => console.error(line),
  };
}

export const isDemoAction = (a: string): a is DemoAction => (DEMO_ACTIONS as readonly string[]).includes(a);

/** The guard's reads, or undefined once `GUARD_READ_MS` has passed without them. */
const boundedInput = (d: DemoDeps, chain: ChainKey | 'both') =>
  Promise.race([d.guardInput(chain), d.timeout(GUARD_READ_MS).then(() => undefined)]);

/**
 * One click: limits, the service guard, the action's plan (a drain the policy would not act on answers 409 here), the
 * signer's funds, then the click is counted and the orders sent. Inside the signer lock the funds are checked again
 * against fresh balances. Nothing is signed before every check passes; a click that ends up sending nothing gets its
 * orders back. Every transaction that was broadcast comes back in the answer, with its hash.
 */
export async function handleDemo(action: DemoAction, ip: string, d: DemoDeps): Promise<Response> {
  const startMs = d.now();
  if (!d.configured()) return json(503, { error: 'not-configured' });
  const orders = ORDERS_PER_ACTION[action];
  const limited = (nowMs: number) => {
    const r = d.limiter.check(ip, nowMs, orders);
    return r.ok ? undefined : json(429, { error: 'rate-limited', reason: r.reason, retryAfterSec: r.retryAfterSec }, { 'Retry-After': String(r.retryAfterSec) });
  };
  const early = limited(startMs);
  if (early) return early;

  let committed = false;
  const refund = () => {
    if (committed) d.limiter.refund(ip, d.now(), orders);
  };
  try {
    let control: ControlAvailability | undefined;
    if (action === 'control') {
      control = d.control();
      if (!control.ok) return json(503, { error: 'not-deployed', note: control.note });
    }

    const chain = chainOfAction(action);
    const input = await boundedInput(d, chain);
    if (!input) return json(503, { error: 'refused', reason: 'stale' });
    const service = evaluateGuard(input, chain, []);
    if (!service.ok) return json(503, { error: 'refused', reason: service.reason });

    const plan = planAction(action, input, d.config);
    if (plan.kind === 'drain-refused') {
      const last = await d.lastMove().catch(() => undefined);
      const body: DrainRefusalDTO = { ...plan.body, ...(last ? { lastMove: moveDTO(last) } : {}) };
      return json(409, body);
    }
    const funds = evaluateGuard(input, chain, plan.spend);
    if (!funds.ok) return json(503, { error: 'refused', reason: funds.reason });

    // Checked again with no await before the commit, so clicks arriving meanwhile cannot slip past the limits.
    const now = d.now();
    const late = limited(now);
    if (late) return late;
    d.limiter.commit(ip, now, orders);
    committed = true;

    const run: RunDeps = {
      signer: d.signer(),
      nonces: d.nonces(),
      now: d.now,
      sleep: d.sleep,
      timeout: d.timeout,
      deadlineMs: startMs + RECEIPT_BUDGET_MS,
      spent: d.spent,
      inFlight: d.inFlight,
    };
    let result: DemoResultDTO;
    switch (plan.kind) {
      case 'swap':
        result = await runSwap(run, action as 'swap-base' | 'swap-unichain', plan.chain, plan.side);
        break;
      case 'burst':
        result = await runBurst(run, plan.buyChain, plan.spend);
        if (result.orders.length + (result.pending?.length ?? 0) + (result.failed?.length ?? 0) === 0) {
          refund();
          return json(502, { error: 'send-failed', note: result.note });
        }
        break;
      case 'drain':
        result = await runDrain(run, plan.sizing);
        break;
      case 'control': {
        if (!control?.ok) return json(503, { error: 'not-deployed' });
        result = { action, orders: [], control: await runControl(control.port) };
        break;
      }
    }
    const budget = { ordersToday: d.limiter.ordersToday(d.now()), dailyCap: d.config.dailyCap };
    return json(200, { ...result, budget });
  } catch (err) {
    if (err instanceof SentNoOrder) {
      return json(502, { error: 'send-failed', chain: err.chain, txHash: err.txHash });
    }
    if (err instanceof Busy) {
      refund();
      return json(503, { error: 'busy', retryAfterSec: err.retryAfterSec }, { 'Retry-After': String(err.retryAfterSec) });
    }
    if (err instanceof FundsShort) {
      refund();
      return json(503, { error: 'refused', reason: 'signer-funds' });
    }
    if (err instanceof FundsUnread || err instanceof QuoteUnusable) {
      refund();
      d.log(`demo ${action} refused: ${redact(err)}`);
      return json(503, { error: 'refused', reason: 'stale' });
    }
    if (err instanceof SignerMissing) {
      refund();
      return json(503, { error: 'not-configured' });
    }
    d.log(`demo ${action} failed: ${redact(err)}`);
    return json(502, { error: 'send-failed' });
  }
}

/** Every button's state for the panel, from the same checks a click runs (nothing is signed). */
export async function demoButtons(d: DemoDeps): Promise<DemoStatusDTO> {
  const limits = {
    perMinute: d.config.perMinute,
    perDay: d.config.perDay,
    perDayOrders: d.config.perDayOrders,
    dailyCap: d.config.dailyCap,
    capUsdc: d.config.drainMaxUsdc.toString(),
  };
  const control = d.control();
  const controlOff: DemoButtonDTO | undefined = control.ok ? undefined : { ok: false, reason: 'not-deployed', note: control.note };
  const all = (b: DemoButtonDTO) =>
    Object.fromEntries(DEMO_ACTIONS.map((a) => [a, a === 'control' && controlOff ? controlOff : b])) as Record<DemoAction, DemoButtonDTO>;
  if (!d.configured()) {
    return { configured: false, buttons: all({ ok: false, reason: 'not-configured' }), limits, asOfMs: d.now(), stale: false };
  }

  const input = await boundedInput(d, 'both');
  if (!input) return { configured: true, buttons: all({ ok: false, reason: 'stale' }), limits, asOfMs: d.now(), stale: true };
  const buttons = {} as Record<DemoAction, DemoButtonDTO>;
  for (const action of DEMO_ACTIONS) {
    if (action === 'control' && controlOff) {
      buttons.control = controlOff;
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
      const b: DemoButtonDTO = { ok: true, ...(need ? { needUsdc: need } : {}) };
      if (plan.body.gate) b.gated = plan.body.gate.kind;
      else if (plan.body.error === 'drain-not-needed') b.notNeeded = true;
      else {
        b.overCap = true;
        b.limitedBy = need === undefined || BigInt(need) > d.config.drainMaxUsdc ? 'cap' : 'signer';
      }
      buttons[action] = b;
      continue;
    }
    const funds = evaluateGuard(input, chain, plan.spend);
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
  return {
    configured: true,
    ...(signer ? { signer } : {}),
    buttons,
    limits,
    asOfMs: input.asOfMs,
    stale: input.stale,
    ...(input.stale ? { staleSinceMs: input.asOfMs } : {}),
  };
}
