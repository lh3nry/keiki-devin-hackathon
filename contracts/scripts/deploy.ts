import { network } from "hardhat";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { deployDefi, type DefiDeployment } from "./lib/defi.js";

const { viem, networkName } = await network.connect();
const file = path.resolve(import.meta.dirname, "..", "deployments", `${networkName}.json`);
mkdirSync(path.dirname(file), { recursive: true });
const load = () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as DefiDeployment) : undefined);

// Load-balanced public RPCs can lag a block behind and hand out a stale nonce.
// Every step is resumable from the saved state, so retry those transient errors.
const RETRYABLE = /nonce too low|replacement transaction underpriced|already known|in-flight transaction limit/i;
for (let attempt = 1; ; attempt++) {
  try {
    await deployDefi(viem, {
      state: load(),
      save: (s) => writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`),
      poolSeed: 1_000_000n,
      demoDeposit: 10_000n,
      log: console.log,
    });
    break;
  } catch (err) {
    if (attempt >= 8 || !RETRYABLE.test(String(err))) throw err;
    console.log(`Transient RPC error (attempt ${attempt}), resuming in 15s: ${String(err).split("\n")[0]}`);
    await sleep(15_000);
  }
}
console.log(`Saved ${path.relative(process.cwd(), file)}`);
