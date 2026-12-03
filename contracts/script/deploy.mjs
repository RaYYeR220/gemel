#!/usr/bin/env node
// Deploys and wires Gemel with the forge scripts in this folder, then writes the deployment records the SDK reads,
// taken from forge's broadcast receipts.
//
// Run from contracts/:  node script/deploy.mjs <step>
//   clearing             DeployClearing on Lasna                  -> $DEPLOYMENTS_DIR/lasna.json
//   chain base|unichain  DeployChain on that chain                -> $DEPLOYMENTS_DIR/<chainId>.json
//   configure            Configure on Base Sepolia, Unichain Sepolia, then Lasna
//   seed                 Seed on both chains, at one ETH/USD price
//   all                  every step above, in that order
//   status               the clearing contract's books, read only
//
// Env: GEMEL_DEPLOYER_KEY (required to send), GEMEL_RPC_LASNA, GEMEL_RPC_BASE / GEMEL_RPC_UNICHAIN (reads),
// GEMEL_RPC_BASE_SEND / GEMEL_RPC_UNICHAIN_SEND (where forge sends transactions), DEPLOYMENTS_DIR (default deployments), GEMEL_TX_LOG (file in DEPLOYMENTS_DIR every sent transaction is appended to, default
// txs.json), GEMEL_RESUME=1 (DeployChain reuses the gETH and hook already recorded for the chain), and whatever the
// forge scripts read: GEMEL_RC_FUNDING, GEMEL_PROXY_DEPOSIT, GEMEL_SEED_USDC, GEMEL_BATCH_BLOCKS.
// The key is handed to forge through the environment only; nothing here prints or writes it.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = resolve(ROOT, process.env.DEPLOYMENTS_DIR ?? "deployments");
const TX_LOG = join(DIR, process.env.GEMEL_TX_LOG ?? "txs.json");

// The same variables and defaults as the SDK: `read` serves calls and balances, `send` takes forge's transactions.
const env = (name, fallback) => process.env[name] || fallback;
const LASNA_RPC = env("GEMEL_RPC_LASNA", "https://lasna-rpc.rnk.dev/");
const CHAINS = {
  lasna: { id: 5318007, read: LASNA_RPC, send: LASNA_RPC },
  base: {
    id: 84532,
    read: env("GEMEL_RPC_BASE", "https://base-sepolia-rpc.publicnode.com"),
    send: env("GEMEL_RPC_BASE_SEND", "https://sepolia.base.org"),
  },
  unichain: {
    id: 1301,
    read: env("GEMEL_RPC_UNICHAIN", "https://sepolia.unichain.org"),
    send: env("GEMEL_RPC_UNICHAIN_SEND", "https://sepolia.unichain.org"),
  },
};
const USDC = {
  base: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  unichain: "0x31d0220469e10c4E71834a79b1f276d740d3768F",
};
// Chainlink ETH/USD on Base Sepolia, 8 decimals.
const ETH_USD_FEED = "0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1";


function run(cmd, args, extraEnv = {}, capture = false) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed (exit ${r.status})`);
  return capture ? r.stdout.trim() : "";
}

function cast(chain, ...args) {
  return run("cast", [...args, "--rpc-url", CHAINS[chain].read], {}, true)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s*\[.*\]$/, ""));
}

const checksum = (addr) => run("cast", ["to-check-sum-address", addr], {}, true);

function readRecord(name, optional = false) {
  const file = join(DIR, name);
  if (!existsSync(file)) {
    if (optional) return undefined;
    throw new Error(`${file} is missing: run the step that writes it first`);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeRecord(name, record) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, name), JSON.stringify(record, null, 2) + "\n");
  console.log(`wrote ${join(DIR, name)}`);
}

/// Lasna's RPC refuses any transaction whose gas limit times max fee exceeds 1 lREACT, and its base fee is a flat
/// 100 gwei. The clearing contract's deploy uses about 9.25M gas and needs a limit about 1% above that (the 63/64
/// rule on the engine it creates), so it goes out with a 5% margin at a 101 gwei max fee. Lighter Lasna calls get a
/// 2x margin, since Reactive bills only the gas used and a subscription can cost more on chain than in simulation.
function gasFlags(script, chain) {
  if (chain !== "lasna") return [];
  const margin = script === "DeployClearing.s.sol" ? "105" : "200";
  return ["--gas-estimate-multiplier", margin, "--with-gas-price", "101gwei", "--priority-gas-price", "1"];
}

/// Runs one forge script with --broadcast and returns what it sent: its return values, the libraries forge linked,
/// and every transaction with its receipt. A run that sent nothing returns no transactions.
function forgeScript(script, chain, env = {}) {
  if (!process.env.GEMEL_DEPLOYER_KEY) throw new Error("set GEMEL_DEPLOYER_KEY");
  const { id, send: rpc } = CHAINS[chain];
  const latest = join(ROOT, "broadcast", script, String(id), "run-latest.json");
  const before = existsSync(latest) ? statSync(latest).mtimeMs : 0;
  const args = ["script", `script/${script}`, "--rpc-url", rpc, "--broadcast", "--slow", ...gasFlags(script, chain)];
  run("forge", args, env);
  if (!existsSync(latest) || statSync(latest).mtimeMs === before) return { returns: {}, libraries: [], txs: [] };

  const out = JSON.parse(readFileSync(latest, "utf8"));
  const receipts = new Map(out.receipts.map((r) => [r.transactionHash.toLowerCase(), r]));
  const txs = out.transactions.map((t) => {
    const r = receipts.get(t.hash.toLowerCase());
    return {
      step: script.replace(/\.s\.sol$/, ""),
      chain,
      chainId: id,
      hash: t.hash,
      kind: t.transactionType,
      what: t.function ?? t.contractName ?? null,
      contract: t.contractName ?? null,
      address: t.contractAddress ?? t.transaction?.to ?? null,
      block: r ? Number(r.blockNumber) : null,
      gasUsed: r ? Number(r.gasUsed) : null,
      status: r ? Number(r.status) : null,
    };
  });
  logTxs(txs);
  const failed = txs.filter((t) => t.status !== 1);
  if (failed.length) throw new Error(`${script} on ${chain}: ${failed.map((t) => t.hash).join(", ")} did not succeed`);
  const returns = Object.fromEntries(Object.entries(out.returns ?? {}).map(([k, v]) => [k, v.value]));
  return { returns, libraries: out.libraries ?? [], txs };
}

function logTxs(txs) {
  if (!txs.length) return;
  mkdirSync(DIR, { recursive: true });
  const log = existsSync(TX_LOG) ? JSON.parse(readFileSync(TX_LOG, "utf8")) : [];
  log.push(...txs);
  writeFileSync(TX_LOG, JSON.stringify(log, null, 2) + "\n");
}

const firstBlock = (txs) => Math.min(...txs.map((t) => t.block).filter((b) => b !== null));

function deployClearing() {
  const { returns, libraries, txs } = forgeScript("DeployClearing.s.sol", "lasna");
  const rc = checksum(returns.rc);
  const deploy = txs.find((t) => t.contract === "GemelClearing" && t.kind.startsWith("CREATE"));
  // forge links every external library the clearing contract uses: "path:Name:address" each.
  const library = (name) => {
    const linked = libraries.map((l) => l.split(":")).find(([, n]) => n === name);
    const address = linked ? linked[2] : txs.find((t) => t.contract === name)?.address;
    if (!address) throw new Error(`no ${name} library in the DeployClearing broadcast`);
    return checksum(address);
  };
  const [engine] = cast("lasna", "call", rc, "engine()(address)");
  writeRecord("lasna.json", {
    rc,
    engine: checksum(engine),
    operations: library("Operations"),
    lpOps: library("LpOps"),
    deployBlock: deploy.block,
  });
}

function deployChain(name) {
  const { id } = CHAINS[name];
  const { rc } = readRecord("lasna.json");
  const env = { GEMEL_RC: rc };
  const prev = process.env.GEMEL_RESUME === "1" ? readRecord(`${id}.json`, true) : undefined;
  if (prev) Object.assign(env, { GEMEL_GETH: prev.gEth, GEMEL_HOOK: prev.hook });

  const { returns, txs } = forgeScript("DeployChain.s.sol", name, env);
  const gEth = checksum(returns.gEth ?? prev.gEth);
  const hook = checksum(returns.hook ?? prev.hook);
  const usdc = USDC[name];
  const [currency0, currency1] = BigInt(gEth) < BigInt(usdc) ? [gEth, usdc] : [usdc, gEth];
  const blocks = txs.length ? [firstBlock(txs)] : [];
  if (prev) blocks.push(prev.deployBlock);
  writeRecord(`${id}.json`, {
    chainId: id,
    hook,
    gEth,
    usdc,
    poolKey: { currency0, currency1, fee: 0, tickSpacing: 1, hooks: hook },
    deployBlock: Math.min(...blocks),
  });
}

function configure() {
  const lasna = readRecord("lasna.json");
  const base = readRecord(`${CHAINS.base.id}.json`);
  const unichain = readRecord(`${CHAINS.unichain.id}.json`);
  forgeScript("Configure.s.sol", "base", { GEMEL_HOOK: base.hook, GEMEL_REMOTE_HOOK: unichain.hook });
  forgeScript("Configure.s.sol", "unichain", { GEMEL_HOOK: unichain.hook, GEMEL_REMOTE_HOOK: base.hook });
  forgeScript("Configure.s.sol", "lasna", {
    GEMEL_RC: lasna.rc,
    GEMEL_HOOK_BASE: base.hook,
    GEMEL_HOOK_UNICHAIN: unichain.hook,
  });
}

function seed() {
  // One price for both chains, so the second deposit joins the first at the pool's own ratio.
  const usdc = BigInt(process.env.GEMEL_SEED_USDC ?? "10000000");
  const [, answer] = cast("base", "call", ETH_USD_FEED, "latestRoundData()(uint80,int256,uint256,uint256,uint80)");
  const gEth = process.env.GEMEL_SEED_GETH ?? String((usdc * 10n ** 20n) / BigInt(answer));
  console.log(`seeding ${usdc} USDC + ${gEth} gETH (wei) per chain at ETH/USD ${Number(answer) / 1e8}`);
  for (const name of ["base", "unichain"]) {
    const { hook } = readRecord(`${CHAINS[name].id}.json`);
    forgeScript("Seed.s.sol", name, { GEMEL_HOOK: hook, GEMEL_SEED_USDC: String(usdc), GEMEL_SEED_GETH: gEth });
  }
}

function status() {
  const { rc } = readRecord("lasna.json");
  const read = (sig, ...args) => cast("lasna", "call", rc, sig, ...args).join(" ");
  console.log(`rc            ${rc}`);
  console.log(`balance       ${cast("lasna", "balance", rc, "--ether")[0]} lREACT`);
  console.log(`reserves      ${read("reserves()(uint256,uint256)")} (gETH wei, USDC raw)`);
  console.log(`totalShares   ${read("totalShares()(uint256)")}`);
  console.log(`batchId       ${read("batchId()(uint64)")}`);
  console.log(`openCount     ${read("openCount()(uint256)")}`);
  console.log(`outboxLive    ${read("outboxLive()(uint64)")}`);
  console.log(`cronActive    ${read("cronActive()(bool)")}`);
  for (const [i, name] of ["base", "unichain"].entries()) {
    const custody = [0, 1].map((a) => read("custodyOf(uint8,uint8)(uint256)", String(i), String(a)));
    console.log(`custody ${name.padEnd(8)} ${custody.join(" ")} (gETH wei, USDC raw)`);
  }
}

const [step, arg] = process.argv.slice(2);
const steps = {
  clearing: deployClearing,
  chain: () => {
    if (!["base", "unichain"].includes(arg)) throw new Error("usage: chain base|unichain");
    deployChain(arg);
  },
  configure,
  seed,
  status,
  all: () => {
    deployClearing();
    deployChain("base");
    deployChain("unichain");
    configure();
    seed();
  },
};

if (!steps[step]) {
  console.error("usage: node script/deploy.mjs clearing | chain base|unichain | configure | seed | all | status");
  process.exit(2);
}
try {
  steps[step]();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
