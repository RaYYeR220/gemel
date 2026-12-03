// Recorded JSON-RPC answers, for read tests that run with no network: `capture-fixtures.ts` records every request a
// read makes and what the endpoint said; tests replay the same answers through a viem `custom` transport.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { custom, http, type Transport } from 'viem';

export type Net = 'base' | 'unichain' | 'lasna';
export const NETS: readonly Net[] = ['base', 'unichain', 'lasna'];

/** Per chain, `method params` to the raw result. */
export type RpcRecord = Record<Net, Record<string, unknown>>;

export interface RpcFixture {
  schema: 'gemel.rpc-fixture/1';
  name: string;
  capturedAt: string;
  /** Set when the answers were edited from a captured fixture to stage a case the live pool has not produced. */
  synthetic?: { from: string; change: string };
  subject: Record<string, string>;
  /** The deployment the answers belong to, so a later redeploy never invalidates them. */
  deployment: unknown;
  rpc: RpcRecord;
  /** What the read returned when captured, bigints as decimal strings. */
  expected?: unknown;
}

export const emptyRecord = (): RpcRecord => ({ base: {}, unichain: {}, lasna: {} });

export const rpcKey = (method: string, params: unknown): string => `${method} ${JSON.stringify(params ?? [])}`;

/** JSON with bigints as decimal strings. */
export const toJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

/** HTTP transports that write every answer into `into`. */
export function recordingTransports(urls: Record<Net, string>, into: RpcRecord): Record<Net, Transport> {
  const make = (net: Net): Transport => {
    const inner = http(urls[net])({ retryCount: 3 } as never);
    return custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          const result = await inner.request({ method, params } as never);
          into[net][rpcKey(method, params)] = result;
          return result;
        },
      },
      { retryCount: 0 },
    );
  };
  return { base: make('base'), unichain: make('unichain'), lasna: make('lasna') };
}

export interface Call {
  net: Net;
  method: string;
  params: unknown;
}

/** The missing answer names the request, so a changed read path shows exactly what it now asks for. */
export class FixtureMiss extends Error {
  constructor(net: Net, key: string) {
    super(`no recorded answer on ${net} for ${key}`);
    this.name = 'FixtureMiss';
  }
}

/** Transports that answer from `rpc` and log each request into `calls`; an unrecorded request throws. */
export function replayTransports(rpc: RpcRecord, calls: Call[] = []): Record<Net, Transport> {
  const make = (net: Net): Transport =>
    custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          calls.push({ net, method, params });
          const key = rpcKey(method, params);
          if (!(key in rpc[net])) throw new FixtureMiss(net, key);
          // A copy, so a read can never change the record.
          return structuredClone(rpc[net][key]);
        },
      },
      { retryCount: 0 },
    );
  return { base: make('base'), unichain: make('unichain'), lasna: make('lasna') };
}

export function loadFixture(name: string): RpcFixture {
  const url = new URL(`./fixtures/live/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), 'utf8')) as RpcFixture;
}
