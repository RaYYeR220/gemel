import { latencySample } from '@gemel/sdk';
import type { BatchView, GemelStatus, MoveTrace, OrderTrace, Scoreboard } from '@gemel/sdk';

/** A value as it crosses the wire: every bigint becomes a decimal string. */
export type Serialized<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? Serialized<U>[]
    : T extends object
      ? { [K in keyof T]: Serialized<T[K]> }
      : T;

/** JSON-safe copy of `v`: bigints as decimal strings, nothing else changed. */
export function toDTO<T>(v: T): Serialized<T> {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

/** What every cached read says about its age. */
export interface Freshness {
  asOfMs: number;
  stale: boolean;
  /** When the last good read was taken, present only while the value is stale. */
  staleSinceMs?: number;
}

/** `totalShares` (raw LP shares outstanding) rides along when its own read succeeded; it never makes the state stale. */
export type StateDTO = Serialized<GemelStatus> & { scoreboard: Scoreboard; totalShares?: string } & Freshness;

/** `latencyMs` appears only for a complete fill (`latencySample`); `incomplete` rides along. */
export type OrderTraceDTO = Omit<Serialized<OrderTrace>, 'latencyMs'> & { latencyMs?: number };

export type BatchDTO = Omit<Serialized<BatchView>, 'orders'> & { orders: OrderTraceDTO[] };

export type MoveTraceDTO = Serialized<MoveTrace>;

export function orderTraceDTO(t: OrderTrace): OrderTraceDTO {
  const { latencyMs: _unsampled, ...rest } = toDTO(t);
  const sample = latencySample(t);
  return sample === undefined ? rest : { ...rest, latencyMs: sample };
}

export function batchDTO(b: BatchView): BatchDTO {
  return { ...toDTO({ ...b, orders: [] }), orders: b.orders.map(orderTraceDTO) };
}

export const moveDTO = (m: MoveTrace): MoveTraceDTO => toDTO(m);
