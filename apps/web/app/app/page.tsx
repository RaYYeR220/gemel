import type { Metadata } from 'next';
import { ControlSliceResult, RealGapResult, ReplayResult, loadDeployment } from '@gemel/sdk';
import { AppView } from '@/components/app/AppView';
import { DemoPanel } from '@/components/app/DemoPanel';
import type { LatencyResult } from '@/components/app/LatencyPanel';
import { ProofPanel, type ContractList } from '@/components/app/ProofPanel';
import { demoConfig } from '@/lib/server/demo/limits';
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

export default function AppPage() {
  const replay = ReplayResult.safeParse(result('replay'));
  const realGap = RealGapResult.safeParse(result('real-gap'));
  const slice = ControlSliceResult.safeParse(result('control-slice'));
  return (
    <AppView
      latency={result('latency') as LatencyResult | null}
      rcFloorWei={demoConfig().rcFloorWei.toString()}
      demo={<DemoPanel />}
      proof={
        <ProofPanel
          replay={replay.success ? replay.data : null}
          realGap={realGap.success ? realGap.data : null}
          controlSlice={slice.success ? slice.data : null}
          contracts={contracts()}
        />
      }
    />
  );
}
