// Runs the verify CLI against the recorded fixture; used by a test that starts it with an empty environment.
import { main } from '../../src/verify-onchain.ts';
import { verifySetup } from './verifyReplay.ts';

const { transports, deployment } = verifySetup();
void deployment;
const code = await main([], { transports, out: () => {} });
console.log(`exit ${code}`);
process.exit(code);
