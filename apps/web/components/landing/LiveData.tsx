'use client';

import { createContext, useContext, useMemo } from 'react';
import type { BatchDTO, MoveTraceDTO, StateDTO } from '@/lib/dto';
import { playList, playMoves, type PlayBatch, type PlayMove } from '@/lib/heroModel';
import { shapes, usePoll } from '@/lib/client/usePoll';

export interface Live {
  /** Batches that carried orders, oldest first: live when the API has any, else the recorded ones. */
  batches: PlayBatch[];
  moves: PlayMove[];
  source: 'live' | 'recorded';
  /** The live API has answered (or given up): the source will not change on its own. */
  settled: boolean;
  state?: StateDTO;
  /** The newest batch the live API knows of: the clearing contract's own count, else the latest cleared batch. */
  latestBatchId?: string;
  stateStale: boolean;
  stateStaleSinceMs?: number;
}

const Ctx = createContext<Live | null>(null);

export function useLive(): Live {
  const v = useContext(Ctx);
  if (!v) throw new Error('useLive outside LiveData');
  return v;
}

interface Props {
  recorded: BatchDTO[];
  recordedMoves: MoveTraceDTO[];
  children: React.ReactNode;
}

/** Polls the data API once for the whole landing and falls back to the recorded testnet batches. */
export function LiveData({ recorded, recordedMoves, children }: Props) {
  const batches = usePoll<{ batches: BatchDTO[] }>('/api/batches?limit=30', 4000, shapes.batches);
  const moves = usePoll<{ moves: MoveTraceDTO[] }>('/api/moves?limit=20', 20_000, shapes.moves);
  const state = usePoll<StateDTO>('/api/state', 5000, shapes.state);

  const liveList = useMemo(() => (batches.data ? playList(batches.data.batches) : []), [batches.data]);
  const recordedList = useMemo(() => playList(recorded), [recorded]);
  const source: Live['source'] = liveList.length ? 'live' : 'recorded';
  const list = source === 'live' ? liveList : recordedList;
  const moveSrc = moves.data?.moves.length ? moves.data.moves : recordedMoves;
  const moveList = useMemo(() => playMoves(moveSrc, list), [moveSrc, list]);

  const newestCleared = batches.data?.batches.reduce<string | undefined>(
    (m, b) => (m === undefined || BigInt(b.batchId) > BigInt(m) ? b.batchId : m),
    undefined,
  );
  const value: Live = {
    batches: list,
    moves: moveList,
    source,
    settled: batches.data !== undefined || batches.error !== undefined,
    state: state.data,
    latestBatchId: state.data?.rc.batchId ?? newestCleared,
    // the proof line's freshness follows whichever read its batch number came from
    stateStale: state.data ? state.stale : batches.stale,
    stateStaleSinceMs: state.data ? state.staleSinceMs : batches.staleSinceMs,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
