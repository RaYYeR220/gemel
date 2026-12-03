import { privateKeyToAccount, type LocalAccount } from 'viem/accounts';

/** The signing keys the runners accept, read from the environment only. */
export type KeyName = 'GEMEL_BENCH_KEY' | 'GEMEL_DEPLOYER_KEY' | 'GEMEL_DEMO_KEY';

/** Raised when a key is unset or malformed. The message names the variable, never its value. */
export class MissingKey extends Error {
  constructor(public readonly key: KeyName) {
    super(`set ${key} to a 32-byte hex private key`);
    this.name = 'MissingKey';
  }
}

export function loadAccount(name: KeyName, env: Record<string, string | undefined> = process.env): LocalAccount {
  const raw = env[name]?.trim();
  if (!raw) throw new MissingKey(name);
  const hex = raw.startsWith('0x') ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new MissingKey(name);
  try {
    return privateKeyToAccount(hex as `0x${string}`);
  } catch {
    throw new MissingKey(name);
  }
}
