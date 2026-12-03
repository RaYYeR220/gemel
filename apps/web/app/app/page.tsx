import type { Metadata } from 'next';
import { RealGapResult, ReplayResult, loadDeployment } from '@gemel/sdk';
import { AppView } from '@/components/app/AppView';
import type { LatencyResult } from '@/components/app/LatencyPanel';
import { ProofPanel, type ContractList, type ControlSlice } from '@/components/app/ProofPanel';
import { readResult, type ResultName } from '@/lib/server/results';

export const metadata: Metadata = {
  title: 'Gemel live exchange',
  description: 'Batches from Base Sepolia and Unichain Sepolia cleared at one price on Reactive Lasna, with every refund, skip and custody check in view.',
};

/** A committed result file, or null while it has not been measured (or cannot be read). */
function result(name: ResultName): unknown {
  const text = readResult(name);
  if (text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The deployed contracts, from the SDK's deployment record: never typed in here. */
function contracts(): ContractList {
  try {
    const d = loadDeployment('main');
    const lasna = [
      { label: 'Clearing contract', address: d.lasna.rc },
      { label: 'Clearing engine', address: d.lasna.engine },
      ...(d.lasna.operations ? [{ label: 'Operations', address: d.lasna.operations }] : []),
      ...(d.lasna.lpOps ? [{ label: 'LP operations', address: d.lasna.lpOps }] : []),
    ];
    const chain = (k: 'base' | 'unichain') => [
      { label: 'Gemel hook', address: d.chains[k].hook },
      { label: 'gETH', address: d.chains[k].gEth },
      { label: 'USDC', address: d.chains[k].usdc },
    ];
    return { lasna, base: chain('base'), unichain: chain('unichain') };
  } catch {
    return { lasna: [], base: [], unichain: [] };
  }
}

const LREACT = 10n ** 18n;

/** `DEMO_RC_FLOOR_LREACT` (whole or decimal lREACT, default 3) in wei. */
function rcFloorWei(): string {
  const raw = process.env.DEMO_RC_FLOOR_LREACT ?? '3';
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(raw.trim());
  if (!m) return (3n * LREACT).toString();
  return (BigInt(m[1]) * LREACT + BigInt((m[2] ?? '').padEnd(18, '0') || '0')).toString();
}

export default function AppPage() {
  const replay = ReplayResult.safeParse(result('replay'));
  const realGap = RealGapResult.safeParse(result('real-gap'));
  return (
    <AppView
      latency={result('latency') as LatencyResult | null}
      rcFloorWei={rcFloorWei()}
      proof={
        <ProofPanel
          replay={replay.success ? replay.data : null}
          realGap={realGap.success ? realGap.data : null}
          controlSlice={result('control-slice') as ControlSlice | null}
          contracts={contracts()}
        />
      }
    />
  );
}
