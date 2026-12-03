import 'server-only';
import { QuoteUnusable, type ChainKey, type MoveTrace } from '@gemel/sdk';
import { DEMO_ACTIONS, moveDTO, type DemoAction, type DemoButtonDTO, type DemoResultDTO, type DemoStatusDTO, type DrainRefusalDTO } from '@/lib/dto';
import { cached, forget } from '@/lib/server/cache';
import { getGemel } from '@/lib/server/gemel';
import {
  BroadcastRefused,
  BroadcastUnknown,
  FundsShort,
  FundsUnread,
  InFlight,
  SentNoOrder,
  TooLate,
  chainOfAction,
  controlAvailability,
  planAction,
  runBurst,
  runDrain,
  runSwap,
  type RunDeps,
} from './actions.ts';
import { evaluateGuard, guardInput, type GuardInput } from './guard.ts';
import { Limiter, ORDERS_PER_ACTION, demoConfig, type DemoConfig } from './limits.ts';
import { Busy, MIN_SEND_MS, NonceKeeper, SignerMissing, demoConfigured, demoNonces, getDemoSigner, type DemoSigner } from './signer.ts';

/**
 * A click's time, counted from its arrival: every read, the signer lock's wait, signing and the receipt wait come out
 * of it, so a click answers well inside the route's 30 s.
 */
export const RECEIPT_BUDGET_MS = 18_000;
/** The longest the guard's reads may take (less if less of the click's time is left). */
export const GUARD_READ_MS = 8_000;
/** The longest the last inventory move is waited for when a drain is refused; the answer goes out without it after that. */
export const LAST_MOVE_MS = 4_000;

export interface DemoDeps {
  config: DemoConfig;
  limiter: Limiter;
  configured: () => boolean;
  signer: () => DemoSigner;
  nonces: () => NonceKeeper;
  inFlight: InFlight;
  guardInput: (chain: ChainKey | 'both') => Promise<GuardInput | undefined>;
  lastMove: () => Promise<MoveTrace | undefined>;
  /** The plain-pool button's state: off, with the reason. */
  control: () => { ok: false; note: string };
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

/** `p`, or undefined once `ms` have passed (never less than nothing). */
const within = <T>(d: DemoDeps, p: Promise<T>, ms: number): Promise<T | undefined> => {
  p.catch(() => undefined);
  return Promise.race([p, d.timeout(Math.max(0, ms)).then(() => undefined)]);
};

/** The guard's reads, or undefined once `GUARD_READ_MS` has passed, or sooner if the click's send time would be eaten. */
const boundedInput = (d: DemoDeps, chain: ChainKey | 'both', deadlineMs?: number) =>
  within(d, d.guardInput(chain), Math.min(GUARD_READ_MS, deadlineMs === undefined ? GUARD_READ_MS : deadlineMs - MIN_SEND_MS - d.now()));

/**
 * One click: limits, the service guard, the action's plan (a drain the policy would not act on answers 409 here), the
 * signer's funds, then the click is counted and the orders sent. Inside the signer lock the funds are checked again
 * against fresh balances. Nothing is broadcast before every check passes, nor with less than `MIN_SEND_MS` of the
 * click's time left. The click's orders are given back only if every broadcast it attempted was definitively refused
 * (or it attempted none): a broadcast that may have landed counts as consumed. Every transaction handed to an
 * endpoint comes back in the answer, with its hash.
 */
export async function handleDemo(action: DemoAction, ip: string, d: DemoDeps): Promise<Response> {
  const startMs = d.now();
  const deadlineMs = startMs + RECEIPT_BUDGET_MS;
  const tally = { attempts: 0, refused: 0 };
  const nothingSent = () => tally.refused === tally.attempts;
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
    if (!committed) return;
    committed = false;
    d.limiter.refund(ip, d.now(), orders);
  };
  try {
    if (action === 'control') return json(503, { error: 'not-deployed', note: d.control().note });

    const chain = chainOfAction(action);
    const input = await boundedInput(d, chain, deadlineMs);
    if (!input) return json(503, { error: 'refused', reason: 'stale' });
    const service = evaluateGuard(input, chain, []);
    if (!service.ok) return json(503, { error: 'refused', reason: service.reason });

    const plan = planAction(action, input, d.config);
    if (plan.kind === 'drain-refused') {
      const last = await within(d, d.lastMove(), Math.min(LAST_MOVE_MS, deadlineMs - d.now()));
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
      deadlineMs,
      spent: d.spent,
      inFlight: d.inFlight,
      tally,
    };
    let result: DemoResultDTO;
    switch (plan.kind) {
      case 'swap':
        result = await runSwap(run, action as 'swap-base' | 'swap-unichain', plan.chain, plan.side);
        break;
      case 'burst':
        result = await runBurst(run, plan.buyChain, plan.spend);
        if (result.orders.length + (result.pending?.length ?? 0) + (result.failed?.length ?? 0) === 0) {
          // Nothing came back as sent, pending or failed: every broadcast was refused.
          if (nothingSent()) refund();
          return json(502, { error: 'send-failed', note: result.note });
        }
        break;
      case 'drain':
        result = await runDrain(run, plan.sizing);
        break;
      case 'control':
        return json(503, { error: 'not-deployed', note: d.control().note });
    }
    if (nothingSent()) refund();
    const budget = { ordersToday: d.limiter.ordersToday(d.now()), dailyCap: d.config.dailyCap };
    return json(200, { ...result, budget });
  } catch (err) {
    // Only a click whose every broadcast was refused (or that attempted none) gets its orders back.
    if (nothingSent()) refund();
    if (err instanceof SentNoOrder) {
      return json(502, { error: 'send-failed', chain: err.chain, txHash: err.txHash });
    }
    if (err instanceof BroadcastUnknown) {
      d.log(`demo ${action} broadcast unclear: ${redact(err)}`);
      return json(502, { error: 'send-unknown', chain: err.chain, txHash: err.txHash });
    }
    if (err instanceof BroadcastRefused) {
      d.log(`demo ${action} broadcast refused: ${redact(err.cause)}`);
      return json(502, { error: 'send-failed', refused: true });
    }
    if (err instanceof Busy || err instanceof TooLate) {
      return json(503, { error: 'busy', retryAfterSec: err.retryAfterSec }, { 'Retry-After': String(err.retryAfterSec) });
    }
    if (err instanceof FundsShort) return json(503, { error: 'refused', reason: 'signer-funds' });
    if (err instanceof FundsUnread || err instanceof QuoteUnusable) {
      d.log(`demo ${action} refused: ${redact(err)}`);
      return json(503, { error: 'refused', reason: 'stale' });
    }
    if (err instanceof SignerMissing) return json(503, { error: 'not-configured' });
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
  const controlOff: DemoButtonDTO = { ok: false, reason: 'not-deployed', note: d.control().note };
  const all = (b: DemoButtonDTO) =>
    Object.fromEntries(DEMO_ACTIONS.map((a) => [a, a === 'control' ? controlOff : b])) as Record<DemoAction, DemoButtonDTO>;
  if (!d.configured()) {
    return { configured: false, buttons: all({ ok: false, reason: 'not-configured' }), limits, asOfMs: d.now(), stale: false };
  }

  const input = await boundedInput(d, 'both');
  // No read came back at all: there is no last value to call stale, only checks that cannot run.
  if (!input) return { configured: true, checksUnavailable: true, buttons: all({ ok: false, reason: 'stale' }), limits, asOfMs: d.now(), stale: false };
  const buttons = {} as Record<DemoAction, DemoButtonDTO>;
  for (const action of DEMO_ACTIONS) {
    if (action === 'control') {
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
