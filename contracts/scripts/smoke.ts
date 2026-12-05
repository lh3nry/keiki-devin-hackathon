import { network } from "hardhat";
import { readFileSync } from "node:fs";
import path from "node:path";
import { formatUnits, parseEventLogs } from "viem";
import { curvePoolAbi, TOKENS, type DefiDeployment } from "./lib/defi.js";

// Harvests every vault, swaps 100 USDC -> USDS through the Curve pool, then prints the FundVault's holdings.
const { viem, networkName } = await network.connect();
const d = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "..", "deployments", `${networkName}.json`), "utf8"),
) as DefiDeployment;
const publicClient = await viem.getPublicClient();
const [wallet] = await viem.getWalletClients();
const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);

const receipt = await publicClient.waitForTransactionReceipt({ hash: await distributor.write.harvest() });
for (const e of parseEventLogs({ abi: distributor.abi, logs: receipt.logs, eventName: "Harvested" })) {
  const t = TOKENS.find((t) => d.tokens[t.key]!.vault?.toLowerCase() === e.args.vault.toLowerCase())!;
  console.log(
    `${t.symbol}: minted ${formatUnits(e.args.minted, t.decimals)}, totalAssets ${formatUnits(e.args.totalAssets, t.decimals)}, pps ${formatUnits(e.args.pricePerShare, t.decimals)}`,
  );
}

const usdc = await viem.getContractAt("MockStablecoin", d.tokens.USDC!.address);
const usds = await viem.getContractAt("MockStablecoin", d.tokens.USDS!.address);
const pool = d.curvePool!.address;
const dx = 100n * 10n ** 6n;
await publicClient.waitForTransactionReceipt({ hash: await usdc.write.mint([wallet.account.address, dx]) });
await publicClient.waitForTransactionReceipt({ hash: await usdc.write.approve([pool, dx]) });
const dy = await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "get_dy", args: [0n, 2n, dx] });
const before = await usds.read.balanceOf([wallet.account.address]);
await publicClient.waitForTransactionReceipt({
  hash: await wallet.writeContract({ address: pool, abi: curvePoolAbi, functionName: "exchange", args: [0n, 2n, dx, (dy * 99n) / 100n] }),
});
const got = (await usds.read.balanceOf([wallet.account.address])) - before;
console.log(`Swapped 100 USDC -> ${formatUnits(got, 18)} USDS`);

const fundVault = await viem.getContractAt("FundVault", d.fundVault!.address);
const [, assets, values] = await fundVault.read.positions();
TOKENS.forEach((t, i) =>
  console.log(`FundVault yv${t.symbol}: ${formatUnits(assets[i], t.decimals)} ${t.symbol} ($${formatUnits(values[i], 6)})`),
);
console.log(`FundVault total value: $${formatUnits(await fundVault.read.totalValue(), 6)}`);
