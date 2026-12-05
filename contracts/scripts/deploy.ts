import { network } from "hardhat";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deployDefi, type DefiDeployment } from "./lib/defi.js";

const { viem, networkName } = await network.connect();
const file = path.resolve(import.meta.dirname, "..", "deployments", `${networkName}.json`);
mkdirSync(path.dirname(file), { recursive: true });
const state = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as DefiDeployment) : undefined;

await deployDefi(viem, {
  state,
  save: (s) => writeFileSync(file, `${JSON.stringify(s, null, 2)}\n`),
  poolSeed: 1_000_000n,
  demoDeposit: 10_000n,
  log: console.log,
});
console.log(`Saved ${path.relative(process.cwd(), file)}`);
