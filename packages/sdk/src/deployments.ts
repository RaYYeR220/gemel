import { z } from 'zod';
import type { Address, Hex } from 'viem';
import { deployments } from './deployments.generated.ts';
import type { ControlDeployment, Deployment, Instance } from './types.ts';

export class GemelNotDeployed extends Error {
  constructor(public readonly what: string) {
    super(`not deployed yet: ${what}`);
    this.name = 'GemelNotDeployed';
  }
}

const addr = z.custom<Address>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v), 'expected a 20-byte address');
const hex32 = z.custom<Hex>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v), 'expected a 32-byte hex');
const uint = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).transform((v) => BigInt(v));

const PoolKeySchema = z.object({
  currency0: addr,
  currency1: addr,
  fee: z.number().int(),
  tickSpacing: z.number().int(),
  hooks: addr,
});

const ChainSchema = z.object({
  chainId: z.number().int(),
  hook: addr,
  gEth: addr,
  usdc: addr,
  poolKey: PoolKeySchema,
  deployBlock: uint,
});

export const DeploymentSchema = z.object({
  lasna: z.object({ rc: addr, engine: addr, operations: addr.optional(), lpOps: addr.optional(), deployBlock: uint }),
  chains: z.object({ base: ChainSchema, unichain: ChainSchema }),
});

const ControlChainSchema = z.object({ poolKey: PoolKeySchema, poolId: hex32, liquidity: uint, deployBlock: uint });
export const ControlSchema = z.object({ chains: z.object({ base: ControlChainSchema, unichain: ControlChainSchema }) });

export function parseDeployment(instance: Instance, raw: unknown): Deployment {
  return { instance, ...DeploymentSchema.parse(raw) };
}

export function parseControl(raw: unknown): ControlDeployment {
  return ControlSchema.parse(raw);
}

type Records = { main?: unknown; ab7?: unknown; control?: unknown };

/** Reads the committed record for an instance; throws GemelNotDeployed when none has been exported yet. */
export function loadDeployment(instance: Instance = 'main', records: Records = deployments): Deployment {
  const raw = records[instance];
  if (!raw) throw new GemelNotDeployed(`instance ${instance}`);
  return parseDeployment(instance, raw);
}

export function loadControl(records: Records = deployments): ControlDeployment {
  const raw = records.control;
  if (!raw) throw new GemelNotDeployed('control pools');
  return parseControl(raw);
}
