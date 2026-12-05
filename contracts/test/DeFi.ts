import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { network } from "hardhat";
import { getAddress, parseEventLogs } from "viem";
import { curvePoolAbi, DEFAULT_WEIGHTS_BPS, deployDefi, ROLES, vaultAbi, type DefiDeployment, type TokenKey } from "../scripts/lib/defi.js";

const YEAR = 365n * 24n * 60n * 60n;

describe("DeFi stack on a Sepolia fork", async () => {
  const { viem, networkHelpers } = await network.connect("sepoliaFork");
  const publicClient = await viem.getPublicClient();
  const [deployer, alice] = await viem.getWalletClients();
  let d: DefiDeployment;

  const token = (k: TokenKey) => viem.getContractAt("MockStablecoin", d.tokens[k]!.address);
  const vaultOf = (k: TokenKey) => d.tokens[k]!.vault!;
  const readVault = <F extends "totalAssets" | "pricePerShare" | "profitMaxUnlockTime" | "deposit_limit">(k: TokenKey, fn: F) =>
    publicClient.readContract({ address: vaultOf(k), abi: vaultAbi, functionName: fn });
  const send = async (hash: `0x${string}`) => publicClient.waitForTransactionReceipt({ hash });

  async function depositAs(k: TokenKey, amount: bigint) {
    const t = await token(k);
    await send(await t.write.mint([alice.account.address, amount]));
    await send(await t.write.approve([vaultOf(k), amount], { account: alice.account }));
    await send(
      await alice.writeContract({ address: vaultOf(k), abi: vaultAbi, functionName: "deposit", args: [amount, alice.account.address] }),
    );
  }

  before(async () => {
    d = await deployDefi(viem, { poolSeed: 1_000_000n });
  });

  it("deploys the tokens with the right decimals and minter roles", async () => {
    assert.equal(await (await token("USDC")).read.decimals(), 6);
    assert.equal(await (await token("USDT")).read.decimals(), 6);
    assert.equal(await (await token("USDS")).read.decimals(), 18);
    const usdc = await token("USDC");
    assert.equal(await usdc.read.hasRole([await usdc.read.MINTER_ROLE(), d.yieldDistributor!]), true);
    await assert.rejects(usdc.write.mint([alice.account.address, 1n], { account: alice.account }));
  });

  it("configures one Yearn vault per token", async () => {
    const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);
    assert.deepEqual((await distributor.read.vaults()).map(getAddress), (["USDC", "USDT", "USDS"] as const).map((k) => getAddress(vaultOf(k))));
    for (const k of ["USDC", "USDT", "USDS"] as const) {
      const asset = await publicClient.readContract({ address: vaultOf(k), abi: vaultAbi, functionName: "asset" });
      assert.equal(getAddress(asset), getAddress(d.tokens[k]!.address));
      assert.equal(await readVault(k, "profitMaxUnlockTime"), 0n);
      assert.equal(await readVault(k, "deposit_limit"), 2n ** 256n - 1n);
      const role = await publicClient.readContract({ address: vaultOf(k), abi: vaultAbi, functionName: "roles", args: [d.yieldDistributor!] });
      assert.equal(role, ROLES.REPORTING_MANAGER);
    }
  });

  it("harvest mints APR yield into the vault and raises the share price immediately", async () => {
    const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!, { client: { wallet: alice } });
    await send(await distributor.write.harvest());
    const principal = 10_000n * 10n ** 6n;
    await depositAs("USDC", principal);
    const [, lastHarvest] = await distributor.read.yieldOf([vaultOf("USDC")]);

    await networkHelpers.time.increase(Number(YEAR));
    const receipt = await send(await distributor.write.harvest());
    const ts = (await publicClient.getBlock({ blockNumber: receipt.blockNumber })).timestamp;
    const expected = (principal * 450n * (ts - lastHarvest)) / (10_000n * YEAR);

    const [event] = parseEventLogs({ abi: distributor.abi, logs: receipt.logs, eventName: "Harvested" }).filter(
      (e) => getAddress(e.args.vault) === getAddress(vaultOf("USDC")),
    );
    assert.equal(event.args.minted, expected);
    assert.equal(event.args.gain, expected);
    assert.equal(await readVault("USDC", "totalAssets"), principal + expected);
    assert.ok((await readVault("USDC", "pricePerShare")) > 10n ** 6n);

    const shares = await publicClient.readContract({ address: vaultOf("USDC"), abi: vaultAbi, functionName: "balanceOf", args: [alice.account.address] });
    await send(
      await alice.writeContract({ address: vaultOf("USDC"), abi: vaultAbi, functionName: "redeem", args: [shares, alice.account.address, alice.account.address] }),
    );
    assert.equal(await (await token("USDC")).read.balanceOf([alice.account.address]), principal + expected);
  });

  it("process_report picks up tokens sent straight to the vault", async () => {
    const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);
    await send(await distributor.write.harvest());
    await depositAs("USDT", 1_000n * 10n ** 6n);
    const airdrop = 100n * 10n ** 6n;
    await send(await (await token("USDT")).write.mint([vaultOf("USDT"), airdrop]));
    const receipt = await send(await distributor.write.harvestVault([vaultOf("USDT")]));
    const [event] = parseEventLogs({ abi: distributor.abi, logs: receipt.logs, eventName: "Harvested" });
    assert.equal(event.args.gain, event.args.minted + airdrop);
  });

  it("only the owner can change APR, and the change harvests first", async () => {
    const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);
    await assert.rejects(distributor.write.setApr([vaultOf("USDS"), 0n], { account: alice.account }));
    await assert.rejects(distributor.write.setApr([vaultOf("USDS"), 10_001n]));

    await send(await distributor.write.harvest());
    await depositAs("USDS", 1_000n * 10n ** 18n);
    await networkHelpers.time.increase(30 * 24 * 60 * 60);
    const before = await readVault("USDS", "totalAssets");
    await send(await distributor.write.setApr([vaultOf("USDS"), 0n]));
    assert.ok((await readVault("USDS", "totalAssets")) > before);

    await networkHelpers.time.increase(30 * 24 * 60 * 60);
    assert.equal(await distributor.read.pendingYield([vaultOf("USDS")]), 0n);
  });

  it("swaps between all three coins through the Curve 3-pool", async () => {
    const pool = d.curvePool!.address;
    const usdc = await token("USDC");
    const usds = await token("USDS");
    const dx = 1_000n * 10n ** 6n;
    await send(await usdc.write.mint([alice.account.address, dx]));
    await send(await usdc.write.approve([pool, dx], { account: alice.account }));
    const dy = await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "get_dy", args: [0n, 2n, dx] });
    assert.ok(dy > 999n * 10n ** 18n && dy < 1_000n * 10n ** 18n);
    const before = await usds.read.balanceOf([alice.account.address]);
    await send(await alice.writeContract({ address: pool, abi: curvePoolAbi, functionName: "exchange", args: [0n, 2n, dx, dy] }));
    assert.equal((await usds.read.balanceOf([alice.account.address])) - before, dy);

    const usdt = await token("USDT");
    await send(await usds.write.approve([pool, dy], { account: alice.account }));
    await send(await alice.writeContract({ address: pool, abi: curvePoolAbi, functionName: "exchange", args: [2n, 1n, dy, 0n] }));
    assert.ok((await usdt.read.balanceOf([alice.account.address])) > 998n * 10n ** 6n);
  });

  describe("FundVault", () => {
    const fundVault = () => viem.getContractAt("FundVault", d.fundVault!.address);
    const near = (actual: bigint, expected: bigint, bps: bigint, msg?: string) =>
      assert.ok(
        (actual > expected ? actual - expected : expected - actual) * 10_000n <= expected * bps,
        `${msg ?? ""} ${actual} not within ${bps} bps of ${expected}`,
      );
    async function fundDeposit(amount: bigint) {
      const fv = await fundVault();
      const usdc = await token("USDC");
      await send(await usdc.write.mint([deployer.account.address, amount]));
      await send(await usdc.write.approve([fv.address, amount]));
      return send(await fv.write.deposit([amount]));
    }

    it("splits one USDC deposit across the three vaults by weight", async () => {
      const amount = 30_000n * 10n ** 6n;
      await fundDeposit(amount);
      const fv = await fundVault();
      const [vaults, , values] = await fv.read.positions();
      assert.deepEqual(vaults.map(getAddress), (["USDC", "USDT", "USDS"] as const).map((k) => getAddress(vaultOf(k))));
      DEFAULT_WEIGHTS_BPS.forEach((w, i) => near(values[i], (amount * BigInt(w)) / 10_000n, 10n, `vault ${i}`));
      near(await fv.read.totalValue(), amount, 10n);
    });

    it("value grows with harvest and deposits report the value before and after", async () => {
      const fv = await fundVault();
      const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);
      const [, , start] = await fv.read.positions();
      await networkHelpers.time.increase(Number(YEAR));
      await send(await distributor.write.harvest());
      const [, , grown] = await fv.read.positions();
      near(grown[0] - start[0], (start[0] * 450n) / 10_000n, 5n, "USDC yield");
      near(grown[1] - start[1], (start[1] * 600n) / 10_000n, 5n, "USDT yield");
      assert.equal(grown[2], start[2], "USDS APR was set to 0");

      const valueHarvested = await fv.read.totalValue();
      const receipt = await fundDeposit(1_000n * 10n ** 6n);
      const [event] = parseEventLogs({ abi: fv.abi, logs: receipt.logs, eventName: "Deposited" });
      near(event.args.valueBefore, valueHarvested, 1n);
      near(event.args.valueAfter, event.args.valueBefore + 1_000n * 10n ** 6n, 10n);
    });

    it("rebalance moves holdings to new weights", async () => {
      const fv = await fundVault();
      await send(await fv.write.setWeights([[2000, 3000, 5000]]));
      await send(await fv.write.rebalance());
      const total = await fv.read.totalValue();
      const [, , values] = await fv.read.positions();
      [2000n, 3000n, 5000n].forEach((w, i) => near(values[i], (total * w) / 10_000n, 10n, `vault ${i}`));
    });

    it("withdraw sends USDC to a recipient", async () => {
      const fv = await fundVault();
      const usdc = await token("USDC");
      const before = await usdc.read.balanceOf([alice.account.address]);
      const amount = 1_000n * 10n ** 6n;
      await send(await fv.write.withdraw([amount, alice.account.address, (amount * 995n) / 1000n]));
      near((await usdc.read.balanceOf([alice.account.address])) - before, amount, 10n);
    });

    it("only the operator can move funds or change weights", async () => {
      const fv = await viem.getContractAt("FundVault", d.fundVault!.address, { client: { wallet: alice } });
      await assert.rejects(fv.write.deposit([1n]));
      await assert.rejects(fv.write.setWeights([[10_000, 0, 0]]));
      await assert.rejects(fv.write.rebalance());
      await assert.rejects(fv.write.withdraw([1n, alice.account.address, 0n]));
      await assert.rejects((await fundVault()).write.setWeights([[5000, 5000, 1]]));
    });
  });
});
