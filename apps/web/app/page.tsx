import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDeployment } from '@gemel/sdk';
import { DemoTeaser } from '@/components/landing/DemoTeaser';
import { Footer, type Contract } from '@/components/landing/Footer';
import { Hero } from '@/components/landing/Hero';
import { HowItWorks } from '@/components/landing/HowItWorks';
import { Limits, type Limit } from '@/components/landing/Limits';
import { LiveData } from '@/components/landing/LiveData';
import { ProofStrip, type ProofRow } from '@/components/landing/ProofStrip';
import { WhyOmni, type OmniCard } from '@/components/landing/WhyOmni';
import s from '@/components/landing/Landing.module.css';
import { RevealFailsafe } from '@/lib/client/revealFailsafe';
import {
  arrivalWindow,
  latencyFacts,
  omniFacts,
  recordedBatches,
  recordedMoves,
  replayFacts,
  secs,
} from '@/lib/landing';
import { readResult, type ResultName } from '@/lib/server/results';

function json(text: string | undefined): unknown {
  if (text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const result = (name: ResultName): unknown => json(readResult(name));

function recentBatchesFile(): unknown {
  const file = join(process.cwd(), 'data', 'recent-batches.json');
  return existsSync(file) ? json(readFileSync(file, 'utf8')) : null;
}

function contracts(): Contract[] {
  try {
    const d = loadDeployment('main');
    return [
      { net: 'lasna', label: 'Clearing contract', address: d.lasna.rc },
      { net: 'lasna', label: 'Clearing engine', address: d.lasna.engine },
      { net: 'base', label: 'Gemel hook', address: d.chains.base.hook },
      { net: 'base', label: 'gETH', address: d.chains.base.gEth },
      { net: 'base', label: 'USDC', address: d.chains.base.usdc },
      { net: 'unichain', label: 'Gemel hook', address: d.chains.unichain.hook },
      { net: 'unichain', label: 'gETH', address: d.chains.unichain.gEth },
      { net: 'unichain', label: 'USDC', address: d.chains.unichain.usdc },
    ];
  } catch {
    return [];
  }
}

const bps = (x: number, dp = 2) => `${x.toFixed(dp)} bps`;

export default function Home() {
  const latencyFile = result('latency');
  const latency = latencyFacts(latencyFile);
  const stream = arrivalWindow(latencyFile);
  const omni = omniFacts(result('omni-ab'));
  const replay = replayFacts(result('replay'), result('real-gap'));
  const moves = recordedMoves(result('moves'));
  const batches = recordedBatches(recentBatchesFile());

  const b = latency ? secs(latency.medianMs.base) : null;
  const u = latency ? secs(latency.medianMs.unichain) : null;

  const proofRows: ProofRow[] = [];
  if (latency && b && u) {
    proofRows.push({
      measure: 'Order to fill, median',
      gemel: `${b} s on Base, ${u} s on Unichain`,
      control: "in the swap's own block",
      how: `live, ${latency.n} testnet orders`,
    });
  }
  if (replay) {
    proofRows.push(
      {
        measure: 'Price gap between the chains',
        gemel: `${bps(replay.gapBps.gemel, 0)}: one curve`,
        control: `${bps(replay.gapBps.control)}, time-weighted`,
        how:
          replay.realGapBps !== undefined
            ? `replay; the real mainnet pools averaged ${bps(replay.realGapBps)} apart`
            : 'replay of real swaps',
      },
      {
        measure: "Trader cost against each venue's own price",
        gemel: bps(replay.costBps.gemel),
        control: bps(replay.costBps.control),
        how: 'replay, same 0.30% fee',
      },
      {
        measure: `LP return against holding, ${replay.hours} h`,
        gemel: bps(replay.lpBps.gemel, 3),
        control: bps(replay.lpBps.control, 3),
        how: 'replay; Gemel LPs slightly behind',
      },
    );
  }
  const proofNote = replay
    ? `Latency is live on testnet. The rest replays ${replay.swaps.toLocaleString('en-US')} real Base and Unichain mainnet swaps from ${replay.hours} hours on the deployed contracts, through Gemel and through two plain pools holding the same depth.`
    : 'Latency is live on testnet.';

  const cards: [OmniCard, OmniCard] | null =
    latency && omni && b && u
      ? [
          {
            dtSec: omni.fromDtSec,
            title: `Reactive Omni: a batch every ${omni.fromDtSec === 1 ? 'second' : `${omni.fromDtSec} seconds`}`,
            rows: [
              { label: 'Order to fill, measured live', value: `median ${b} s on Base, ${u} s on Unichain` },
              { label: `LP loss to arbitrage${omni.modeled ? ', modeled' : ''}`, value: `$${omni.fromUsd.toFixed(2)} per $1M a day` },
            ],
          },
          {
            dtSec: omni.toDtSec,
            title: `Before Omni: a batch every ${omni.toDtSec} seconds`,
            rows: [
              {
                label: 'Order to fill',
                value:
                  latency.legacyBlockSec !== undefined
                    ? `every fill waits ≥ ${latency.legacyBlockSec - omni.fromDtSec} s longer`
                    : `a batch every ${omni.toDtSec} s`,
              },
              {
                label: `LP loss to arbitrage${omni.modeled ? ', modeled' : ''}`,
                value: `$${omni.toUsd.toFixed(2)} per $1M a day, ${omni.ratio.toFixed(2)}×`,
              },
            ],
          },
        ]
      : null;

  const limits: Limit[] = [];
  if (b && u) {
    limits.push({
      title: 'Fills land seconds after the order',
      body: `A plain pool fills in the swap's own block. Gemel pays by callback: a median ${b} s after the order on Base and ${u} s on Unichain.`,
    });
  }
  limits.push({
    title: 'A polling keeper is faster at raw latency',
    body: 'Gemel does not claim to beat one. It runs the whole loop across two chains at one price, with no keeper, relayer or server of ours.',
  });
  const tele = moves.burnToLandMs.gETH;
  const cctp = moves.burnToLandMs.USDC;
  if (tele !== undefined || cctp !== undefined) {
    const parts = [
      tele !== undefined ? `${secs(tele)} s for a gETH teleport` : null,
      cctp !== undefined ? `${secs(cctp)} s for USDC over CCTP` : null,
    ].filter(Boolean);
    limits.push({
      title: 'Inventory moves take seconds',
      body: `Burn to landing took ${parts.join(' and ')}. An order that waits for inventory waits that long.`,
    });
  }

  return (
    <LiveData recorded={batches} recordedMoves={moves.moves}>
      <main className={s.main}>
        <Hero baseSec={b ?? '–'} unichainSec={u ?? '–'} />
        <div className={s.below}>
          <HowItWorks />
          {cards && stream ? (
            <WhyOmni
              window={stream}
              cards={cards}
              footnote={`Both rings replay the same ${stream.arrivals.length} real orders from ${Math.round(stream.lengthMs / 1000)} s of the live latency run, on their real arrival times. LP loss is simulated on real 1-second ETH prices: modeled, not measured live.`}
            />
          ) : null}
          {proofRows.length ? <ProofStrip rows={proofRows} note={proofNote} /> : null}
          <DemoTeaser />
          <Limits items={limits} />
          <Footer contracts={contracts()} />
        </div>
      </main>
      <RevealFailsafe />
    </LiveData>
  );
}
