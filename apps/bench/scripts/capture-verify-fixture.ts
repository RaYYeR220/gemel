// Records every RPC answer one `runChecks` pass reads into test/fixtures/verify-live.json, so verify tests replay a
// real batch with no network. Usage: tsx scripts/capture-verify-fixture.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGemel, readRpcUrl } from '@gemel/sdk';
import { emptyRecord, recordingTransports, toJson } from '../../../packages/sdk/test/rpcFixture.ts';
import { wrap } from '../test/helpers/verifyReplay.ts';
import { runChecks } from '../src/verify-onchain.ts';

const urls = { base: readRpcUrl('base'), unichain: readRpcUrl('unichain'), lasna: readRpcUrl('lasna') };
const rpc = emptyRecord();
const live = recordingTransports(urls, rpc);
// Heads move while the pass runs; pin each chain's first answer so the recording replays as one consistent moment.
const heads = new Map<string, Promise<unknown>>();
const transports = Object.fromEntries(
  (['base', 'unichain', 'lasna'] as const).map((net) => [
    net,
    wrap(live[net], (req, call) => {
      if (req.method !== 'eth_blockNumber') return call();
      if (!heads.has(net)) heads.set(net, call());
      return heads.get(net)!;
    }),
  ]),
) as typeof live;
const gemel = createGemel({ transports });
const checks = await runChecks(gemel, { transports });
const out = {
  schema: 'gemel.rpc-fixture/1',
  name: 'verify-live',
  capturedAt: new Date().toISOString(),
  subject: { instance: 'main' },
  deployment: toJson(gemel.deployment),
  rpc,
  expected: toJson(checks.map((c) => ({ name: c.name, status: c.status }))),
};
const path = fileURLToPath(new URL('../test/fixtures/verify-live.json', import.meta.url));
writeFileSync(path, `${JSON.stringify(out)}\n`);
console.log(checks.map((c) => `${c.status} ${c.name}`).join('\n'));
