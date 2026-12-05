// Runs the verify CLI against the recorded fixture and the deployment it was recorded on; used by a test that starts
// it with an empty environment.
import { main } from '../../src/verify-onchain.ts';
import { verifySetup } from './verifyReplay.ts';

const { transports, deployment } = verifySetup();
const code = await main([], { transports, deployment, control: null, out: () => {} });
console.log(`exit ${code}`);
process.exit(code);
