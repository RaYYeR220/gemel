import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { custom, toEventSelector, type Transport } from 'viem';
import { createGemel, gemelClearingAbi, parseDeployment, type Deployment } from '@gemel/sdk';
import { replayTransports, type RpcFixture } from '../../../../packages/sdk/test/rpcFixture.ts';

export type Net = 'base' | 'unichain' | 'lasna';

export function loadVerifyFixture(): RpcFixture {
  const url = new URL('../fixtures/verify-live.json', import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as RpcFixture;
}

export const BATCH_CLEARED = toEventSelector(
  (gemelClearingAbi as readonly { type: string; name?: string }[]).find((x) => x.type === 'event' && x.name === 'BatchCleared') as never,
);

type Request = (a: { method: string; params?: unknown }) => Promise<unknown>;

/** Wraps a transport so `change` can rewrite or refuse a request on `net`. */
export function wrap(base: Transport, change: (req: { method: string; params?: unknown }, call: () => Promise<unknown>) => Promise<unknown>): Transport {
  return (args) => {
    const inner = base(args) as { request: Request };
    return custom({ request: (req: { method: string; params?: unknown }) => change(req, () => inner.request(req)) }, { retryCount: 0 })(args);
  };
}

export function verifySetup(wrapLasna?: (t: Transport) => Transport): { gemel: ReturnType<typeof createGemel>; transports: Record<Net, Transport>; deployment: Deployment } {
  const fx = loadVerifyFixture();
  const deployment = parseDeployment('main', fx.deployment);
  const rt = replayTransports(fx.rpc);
  const transports = { ...rt, ...(wrapLasna ? { lasna: wrapLasna(rt.lasna) } : {}) };
  return { gemel: createGemel({ deployment, transports }), transports, deployment };
}
