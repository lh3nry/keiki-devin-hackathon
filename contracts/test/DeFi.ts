import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { getAddress, maxUint256, parseEventLogs, type Address, type Hash } from "viem";
import { curvePoolAbi, DEFAULT_WEIGHTS_BPS, deployDefi, ROLES, TOKENS, vaultAbi, type TokenKey } from "../scripts/lib/defi.js";
import { deployLocalFactories } from "../scripts/lib/local.js";

const YEAR = 365n * 24n * 60n * 60n;
const DAY = 24 * 60 * 60;
const KEYS = TOKENS.map((t) => t.key);
const APR = Object.fromEntries(TOKENS.map((t) => [t.key, BigInt(t.aprBps)])) as Record<TokenKey, bigint>;
const usd = (k: TokenKey, whole: bigint) => whole * 10n ** BigInt(TOKENS.find((t) => t.key === k)!.decimals);

describe("DeFi stack (local Yearn v3.0.4 + Curve StableSwap-NG)", async () => {
  const { viem, networkHelpers } = await network.create();
  const publicClient = await viem.getPublicClient();
  const [deployer, alice, relayer] = await viem.getWalletClients();

  async function deployFixture() {
    const factories = await deployLocalFactories(viem);
    const d = await deployDefi(viem, {
      yearnVaultFactory: factories.yearnVaultFactory,
      curveStableSwapNGFactory: factories.curveStableSwapNGFactory,
      poolSeed: 1_000_000n,
    });
    return { d, factories };
  }

  async function setup() {
    const { d, factories } = await networkHelpers.loadFixture(deployFixture);
    const token = (k: TokenKey) => viem.getContractAt("MockStablecoin", d.tokens[k]!.address);
    const vaultOf = (k: TokenKey) => d.tokens[k]!.vault!;
    const distributor = await viem.getContractAt("YieldDistributor", d.yieldDistributor!);
    const fundVault = await viem.getContractAt("FundVault", d.fundVault!.address);
    const pool = d.curvePool!.address;
    const readVault = <F extends "totalAssets" | "totalSupply" | "pricePerShare" | "profitMaxUnlockTime" | "deposit_limit">(
      k: TokenKey,
      fn: F,
    ) => publicClient.readContract({ address: vaultOf(k), abi: vaultAbi, functionName: fn });
    const sharesOf = (k: TokenKey, who: Address) =>
      publicClient.readContract({ address: vaultOf(k), abi: vaultAbi, functionName: "balanceOf", args: [who] });

    async function depositDirect(k: TokenKey, amount: bigint) {
      const t = await token(k);
      await send(await t.write.mint([alice.account.address, amount]));
      await send(await t.write.approve([vaultOf(k), amount], { account: alice.account }));
      await send(await alice.writeContract({ address: vaultOf(k), abi: vaultAbi, functionName: "deposit", args: [amount, alice.account.address] }));
    }

    async function fundDeposit(amount: bigint, from = deployer) {
      const usdc = await token("USDC");
      await send(await usdc.write.mint([from.account.address, amount]));
      await send(await usdc.write.approve([fundVault.address, amount], { account: from.account }));
      return send(await fundVault.write.deposit([amount], { account: from.account }));
    }

    return { d, factories, token, vaultOf, distributor, fundVault, pool, readVault, sharesOf, depositDirect, fundDeposit };
  }

  async function send(hash: Hash) {
    const r = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    return r;
  }
  const blockTime = async (blockNumber: bigint) => (await publicClient.getBlock({ blockNumber })).timestamp;
  const near = (actual: bigint, expected: bigint, bps: bigint, msg = "") =>
    assert.ok(
      (actual > expected ? actual - expected : expected - actual) * 10_000n <= expected * bps,
      `${msg} ${actual} not within ${bps} bps of ${expected}`,
    );

  describe("MockStablecoin", () => {
    it("deploys USDC/USDT/USDS with 6/6/18 decimals", async () => {
      const { token } = await setup();
      for (const t of TOKENS) {
        const c = await token(t.key);
        assert.equal(await c.read.decimals(), t.decimals);
        assert.equal(await c.read.symbol(), t.symbol);
      }
    });

    it("only minters can mint; admin can grant MINTER_ROLE; anyone can burn their own", async () => {
      const { token, d } = await setup();
      const usdc = await token("USDC");
      const role = await usdc.read.MINTER_ROLE();
      assert.equal(await usdc.read.hasRole([role, deployer.account.address]), true);
      assert.equal(await usdc.read.hasRole([role, d.yieldDistributor!]), true);
      await assert.rejects(usdc.write.mint([alice.account.address, 1n], { account: alice.account }), /AccessControlUnauthorizedAccount/);
      await assert.rejects(usdc.write.grantRole([role, alice.account.address], { account: alice.account }));

      await send(await usdc.write.grantRole([role, relayer.account.address]));
      await send(await usdc.write.mint([alice.account.address, 500n], { account: relayer.account }));
      assert.equal(await usdc.read.balanceOf([alice.account.address]), 500n);
      await send(await usdc.write.burn([200n], { account: alice.account }));
      assert.equal(await usdc.read.balanceOf([alice.account.address]), 300n);
    });
  });

  describe("Yearn vaults + YieldDistributor", () => {
    it("configures one Yearn vault per token", async () => {
      const { d, distributor, vaultOf, readVault } = await setup();
      assert.deepEqual((await distributor.read.vaults()).map((a) => getAddress(a)), KEYS.map((k) => getAddress(vaultOf(k))));
      for (const t of TOKENS) {
        const asset = await publicClient.readContract({ address: vaultOf(t.key), abi: vaultAbi, functionName: "asset" });
        assert.equal(getAddress(asset), getAddress(d.tokens[t.key]!.address));
        assert.equal(await readVault(t.key, "profitMaxUnlockTime"), 0n);
        assert.equal(await readVault(t.key, "deposit_limit"), maxUint256);
        const role = await publicClient.readContract({ address: vaultOf(t.key), abi: vaultAbi, functionName: "roles", args: [d.yieldDistributor!] });
        assert.equal(role, ROLES.REPORTING_MANAGER);
        const [apr, , active] = await distributor.read.yieldOf([vaultOf(t.key)]);
        assert.equal(apr, t.aprBps);
        assert.equal(active, true);
      }
    });

    it("harvest on empty vaults is a no-op", async () => {
      const { distributor } = await setup();
      await networkHelpers.time.increase(30 * DAY);
      const r = await send(await distributor.write.harvest({ account: alice.account }));
      const events = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "Harvested" });
      assert.equal(events.length, 3);
      for (const e of events) {
        assert.equal(e.args.minted, 0n);
        assert.equal(e.args.gain, 0n);
      }
    });

    for (const t of TOKENS) {
      it(`${t.symbol}: harvest mints APR yield, process_report books it as gain and pps rises immediately`, async () => {
        const { distributor, depositDirect, vaultOf, readVault, sharesOf, token } = await setup();
        const principal = usd(t.key, 10_000n);
        await depositDirect(t.key, principal);
        const [, lastHarvest] = await distributor.read.yieldOf([vaultOf(t.key)]);
        const supply = await readVault(t.key, "totalSupply");

        await networkHelpers.time.increase(Number(YEAR));
        const r = await send(await distributor.write.harvest({ account: alice.account }));
        const expected = (principal * APR[t.key] * ((await blockTime(r.blockNumber)) - lastHarvest)) / (10_000n * YEAR);
        near(expected, (principal * APR[t.key]) / 10_000n, 1n, "about one year of APR");

        const [e] = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "Harvested" }).filter(
          (x) => getAddress(x.args.vault) === getAddress(vaultOf(t.key)),
        );
        assert.equal(e.args.minted, expected);
        assert.equal(e.args.gain, expected);
        assert.equal(e.args.loss, 0n);
        assert.equal(await readVault(t.key, "totalAssets"), principal + expected);
        assert.equal(await readVault(t.key, "totalSupply"), supply, "no shares minted to lock profit");
        assert.ok((await readVault(t.key, "pricePerShare")) > usd(t.key, 1n));

        const shares = await sharesOf(t.key, alice.account.address);
        await send(
          await alice.writeContract({
            address: vaultOf(t.key),
            abi: vaultAbi,
            functionName: "redeem",
            args: [shares, alice.account.address, alice.account.address],
          }),
        );
        assert.equal(await (await token(t.key)).read.balanceOf([alice.account.address]), principal + expected);
      });
    }

    it("pendingYield accrues linearly and resets on harvest", async () => {
      const { distributor, depositDirect, vaultOf } = await setup();
      const principal = usd("USDT", 1_000n);
      await depositDirect("USDT", principal);
      const [, lastHarvest] = await distributor.read.yieldOf([vaultOf("USDT")]);
      await networkHelpers.time.increase(10 * DAY);
      const now = BigInt(await networkHelpers.time.latest());
      assert.equal(await distributor.read.pendingYield([vaultOf("USDT")]), (principal * 600n * (now - lastHarvest)) / (10_000n * YEAR));
      const r = await send(await distributor.write.harvestVault([vaultOf("USDT")], { account: alice.account }));
      const [e] = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "Harvested" });
      assert.equal(e.args.minted, (principal * 600n * ((await blockTime(r.blockNumber)) - lastHarvest)) / (10_000n * YEAR));
      assert.equal(await distributor.read.pendingYield([vaultOf("USDT")]), 0n);
      await assert.rejects(distributor.read.pendingYield([alice.account.address]), /UnknownVault/);
    });

    it("process_report also picks up tokens sent straight to the vault", async () => {
      const { distributor, depositDirect, token, vaultOf } = await setup();
      await depositDirect("USDT", usd("USDT", 1_000n));
      const airdrop = usd("USDT", 100n);
      await send(await (await token("USDT")).write.mint([vaultOf("USDT"), airdrop]));
      const r = await send(await distributor.write.harvestVault([vaultOf("USDT")]));
      const [e] = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "Harvested" });
      assert.equal(e.args.gain, e.args.minted + airdrop);
    });

    it("setApr is owner-only, bounded, and harvests at the old rate first", async () => {
      const { distributor, depositDirect, vaultOf, readVault } = await setup();
      const vault = vaultOf("USDS");
      await assert.rejects(distributor.write.setApr([vault, 0n], { account: alice.account }), /OwnableUnauthorizedAccount/);
      await assert.rejects(distributor.write.setApr([vault, 10_001n]), /AprTooHigh/);
      await assert.rejects(distributor.write.setApr([alice.account.address, 100n]), /UnknownVault/);

      const principal = usd("USDS", 1_000n);
      await depositDirect("USDS", principal);
      const [, lastHarvest] = await distributor.read.yieldOf([vault]);
      await networkHelpers.time.increase(30 * DAY);
      const r = await send(await distributor.write.setApr([vault, 2_000n]));
      const ts = await blockTime(r.blockNumber);
      const oldRate = (principal * 800n * (ts - lastHarvest)) / (10_000n * YEAR);
      assert.equal(await readVault("USDS", "totalAssets"), principal + oldRate);
      const [upd] = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "AprUpdated" });
      assert.equal(upd.args.oldAprBps, 800n);
      assert.equal(upd.args.newAprBps, 2_000n);

      await networkHelpers.time.increase(30 * DAY);
      const r2 = await send(await distributor.write.harvest());
      const ts2 = await blockTime(r2.blockNumber);
      const newRate = ((principal + oldRate) * 2_000n * (ts2 - ts)) / (10_000n * YEAR);
      assert.equal(await readVault("USDS", "totalAssets"), principal + oldRate + newRate);

      await send(await distributor.write.setApr([vault, 0n]));
      await networkHelpers.time.increase(30 * DAY);
      assert.equal(await distributor.read.pendingYield([vault]), 0n);
    });

    it("addVault is owner-only and rejects duplicates", async () => {
      const { distributor, vaultOf } = await setup();
      await assert.rejects(distributor.write.addVault([vaultOf("USDC"), 100n], { account: alice.account }), /OwnableUnauthorizedAccount/);
      await assert.rejects(distributor.write.addVault([vaultOf("USDC"), 100n]), /VaultExists/);
    });

    it("harvest reverts if the distributor loses its minter role", async () => {
      const { distributor, depositDirect, token } = await setup();
      await depositDirect("USDC", usd("USDC", 1_000n));
      const usdc = await token("USDC");
      await send(await usdc.write.revokeRole([await usdc.read.MINTER_ROLE(), distributor.address]));
      await networkHelpers.time.increase(DAY);
      await assert.rejects(distributor.write.harvest(), /AccessControlUnauthorizedAccount/);
    });
  });

  describe("Curve StableSwap-NG 3-pool", () => {
    it("is seeded with all three coins", async () => {
      const { pool, d } = await setup();
      for (const [i, k] of KEYS.entries()) {
        const coin = await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "coins", args: [BigInt(i)] });
        assert.equal(getAddress(coin), getAddress(d.tokens[k]!.address));
        const bal = await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "balances", args: [BigInt(i)] });
        assert.equal(bal, usd(k, 1_000_000n));
      }
      near(await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "get_virtual_price" }), 10n ** 18n, 1n);
    });

    it("swaps between every pair near 1:1 across decimals", async () => {
      const { pool, token } = await setup();
      for (const [i, from] of KEYS.entries()) {
        for (const [j, to] of KEYS.entries()) {
          if (i === j) continue;
          const dx = usd(from, 1_000n);
          const tIn = await token(from);
          const tOut = await token(to);
          await send(await tIn.write.mint([alice.account.address, dx]));
          await send(await tIn.write.approve([pool, dx], { account: alice.account }));
          const dy = await publicClient.readContract({ address: pool, abi: curvePoolAbi, functionName: "get_dy", args: [BigInt(i), BigInt(j), dx] });
          near(dy, usd(to, 1_000n), 10n, `${from}->${to}`);
          assert.ok(dy < usd(to, 1_000n), "fee is charged");
          const before = await tOut.read.balanceOf([alice.account.address]);
          await send(
            await alice.writeContract({ address: pool, abi: curvePoolAbi, functionName: "exchange", args: [BigInt(i), BigInt(j), dx, dy] }),
          );
          assert.equal((await tOut.read.balanceOf([alice.account.address])) - before, dy);
        }
      }
    });

    it("reverts when min_dy is not met", async () => {
      const { pool, token } = await setup();
      const dx = usd("USDC", 1_000n);
      const usdc = await token("USDC");
      await send(await usdc.write.mint([alice.account.address, dx]));
      await send(await usdc.write.approve([pool, dx], { account: alice.account }));
      await assert.rejects(
        alice.writeContract({ address: pool, abi: curvePoolAbi, functionName: "exchange", args: [0n, 1n, dx, usd("USDT", 1_000n)] }),
      );
    });
  });

  describe("FundVault", () => {
    it("is wired to USDC, the pool, the distributor and the three vaults with default weights", async () => {
      const { fundVault, d, pool, vaultOf } = await setup();
      assert.equal(getAddress(await fundVault.read.baseAsset()), getAddress(d.tokens.USDC!.address));
      assert.equal(getAddress(await fundVault.read.pool()), getAddress(pool));
      assert.equal(getAddress(await fundVault.read.harvester()), getAddress(d.yieldDistributor!));
      const allocs = await fundVault.read.allocations();
      assert.deepEqual(allocs.map((a) => getAddress(a.vault)), KEYS.map((k) => getAddress(vaultOf(k))));
      assert.deepEqual(allocs.map((a) => a.coinIndex), [0n, 1n, 2n]);
      assert.deepEqual(allocs.map((a) => a.weightBps), DEFAULT_WEIGHTS_BPS);
      assert.deepEqual(allocs.map((a) => a.decimals), [6, 6, 18]);
      assert.equal(await fundVault.read.totalValue(), 0n);
    });

    it("deposit splits USDC across the three vaults by weight", async () => {
      const { fundVault, fundDeposit, token, sharesOf, vaultOf } = await setup();
      const amount = usd("USDC", 30_000n);
      const r = await fundDeposit(amount);
      const [vaults, assets, values] = await fundVault.read.positions();
      assert.deepEqual(vaults.map((a) => getAddress(a)), KEYS.map((k) => getAddress(vaultOf(k))));
      assert.equal(values[0], (amount * 3334n) / 10_000n, "USDC slice goes straight in");
      DEFAULT_WEIGHTS_BPS.forEach((w, i) => near(values[i], (amount * BigInt(w)) / 10_000n, 10n, `vault ${i}`));
      assert.equal(values[2], assets[2] / 10n ** 12n);
      near(await fundVault.read.totalValue(), amount, 10n);
      for (const k of KEYS) assert.ok((await sharesOf(k, fundVault.address)) > 0n);
      assert.equal(await (await token("USDC")).read.balanceOf([fundVault.address]), 0n, "no idle USDC left");

      const [e] = parseEventLogs({ abi: fundVault.abi, logs: r.logs, eventName: "Deposited" });
      assert.equal(getAddress(e.args.from), getAddress(deployer.account.address));
      assert.equal(e.args.amount, amount);
      assert.equal(e.args.valueBefore, 0n);
      assert.equal(e.args.valueAfter, await fundVault.read.totalValue());
    });

    it("deposit harvests first and reports value before/after", async () => {
      const { fundVault, fundDeposit, distributor } = await setup();
      await fundDeposit(usd("USDC", 30_000n));
      const [, , start] = await fundVault.read.positions();
      const valueStart = await fundVault.read.totalValue();
      await networkHelpers.time.increase(Number(YEAR));

      const r = await fundDeposit(usd("USDC", 1_000n));
      const harvested = parseEventLogs({ abi: distributor.abi, logs: r.logs, eventName: "Harvested" });
      assert.equal(harvested.length, 3, "deposit triggered a harvest of every vault");
      const [e] = parseEventLogs({ abi: fundVault.abi, logs: r.logs, eventName: "Deposited" });
      const expectedYield = KEYS.reduce((sum, k, i) => sum + (start[i] * APR[k]) / 10_000n, 0n);
      near(e.args.valueBefore - valueStart, expectedYield, 5n, "accrual");
      near(e.args.valueAfter, e.args.valueBefore + usd("USDC", 1_000n), 10n);
    });

    it("harvest grows each position by its APR and emits value before/after", async () => {
      const { fundVault, fundDeposit } = await setup();
      await fundDeposit(usd("USDC", 30_000n));
      const [, , start] = await fundVault.read.positions();
      await networkHelpers.time.increase(Number(YEAR));
      const r = await send(await fundVault.write.harvest({ account: alice.account }));
      const [, , grown] = await fundVault.read.positions();
      KEYS.forEach((k, i) => near(grown[i] - start[i], (start[i] * APR[k]) / 10_000n, 5n, `${k} yield`));
      const [e] = parseEventLogs({ abi: fundVault.abi, logs: r.logs, eventName: "Harvested" });
      assert.equal(e.args.valueBefore, start.reduce((a, b) => a + b, 0n));
      assert.equal(e.args.valueAfter, await fundVault.read.totalValue());
    });

    it("APR changes are reflected in fund accrual", async () => {
      const { fundVault, fundDeposit, distributor, vaultOf } = await setup();
      await fundDeposit(usd("USDC", 30_000n));
      for (const k of KEYS) await send(await distributor.write.setApr([vaultOf(k), 0n]));
      const before = await fundVault.read.totalValue();
      await networkHelpers.time.increase(Number(YEAR));
      await send(await fundVault.write.harvest());
      assert.equal(await fundVault.read.totalValue(), before);

      await send(await distributor.write.setApr([vaultOf("USDS"), 1_000n]));
      const [, , start] = await fundVault.read.positions();
      await networkHelpers.time.increase(Number(YEAR));
      await send(await fundVault.write.harvest());
      const [, , grown] = await fundVault.read.positions();
      assert.equal(grown[0], start[0]);
      assert.equal(grown[1], start[1]);
      near(grown[2] - start[2], start[2] / 10n, 5n);
    });

    it("rebalance moves holdings to new weights", async () => {
      const { fundVault, fundDeposit } = await setup();
      await fundDeposit(usd("USDC", 30_000n));
      const r0 = await send(await fundVault.write.setWeights([[2000, 3000, 5000]]));
      const [w] = parseEventLogs({ abi: fundVault.abi, logs: r0.logs, eventName: "WeightsUpdated" });
      assert.deepEqual(w.args.weightsBps, [2000, 3000, 5000]);
      const valueBefore = await fundVault.read.totalValue();
      const r = await send(await fundVault.write.rebalance());
      const total = await fundVault.read.totalValue();
      const [, , values] = await fundVault.read.positions();
      [2000n, 3000n, 5000n].forEach((wt, i) => near(values[i], (total * wt) / 10_000n, 10n, `vault ${i}`));
      near(total, valueBefore, 10n, "rebalance only costs swap fees");
      const [e] = parseEventLogs({ abi: fundVault.abi, logs: r.logs, eventName: "Rebalanced" });
      assert.equal(e.args.valueAfter, total);

      await send(await fundVault.write.setWeights([[10_000, 0, 0]]));
      await send(await fundVault.write.rebalance());
      const [, , all] = await fundVault.read.positions();
      near(all[0], await fundVault.read.totalValue(), 1n);
      assert.ok(all[1] < usd("USDC", 1n) && all[2] < usd("USDC", 1n), "other vaults drained");
    });

    it("new deposits follow updated weights immediately", async () => {
      const { fundVault, fundDeposit } = await setup();
      await send(await fundVault.write.setWeights([[0, 0, 10_000]]));
      await fundDeposit(usd("USDC", 5_000n));
      const [, , values] = await fundVault.read.positions();
      assert.equal(values[0], 0n);
      assert.equal(values[1], 0n);
      near(values[2], usd("USDC", 5_000n), 10n);
    });

    it("withdraw redeems pro rata, swaps to USDC and sends it to the recipient", async () => {
      const { fundVault, fundDeposit, token } = await setup();
      await fundDeposit(usd("USDC", 30_000n));
      await networkHelpers.time.increase(30 * DAY);
      const usdc = await token("USDC");
      const amount = usd("USDC", 3_000n);
      await send(await fundVault.write.harvest());
      const [, , before] = await fundVault.read.positions();
      const r = await send(await fundVault.write.withdraw([amount, alice.account.address, (amount * 995n) / 1000n]));
      const received = await usdc.read.balanceOf([alice.account.address]);
      near(received, amount, 10n);
      const [e] = parseEventLogs({ abi: fundVault.abi, logs: r.logs, eventName: "Withdrawn" });
      assert.equal(getAddress(e.args.to), getAddress(alice.account.address));
      assert.equal(e.args.requested, amount);
      assert.equal(e.args.amountOut, received);
      assert.ok(e.args.valueBefore >= before.reduce((a, b) => a + b, 0n), "harvested before withdrawing");
      near(e.args.valueAfter, e.args.valueBefore - amount, 5n);
      const [, , after] = await fundVault.read.positions();
      after.forEach((v, i) => near(v, (before[i] * 9n) / 10n, 20n, `vault ${i} pro rata`));
    });

    it("withdraw of more than the fund caps at total value and empties it", async () => {
      const { fundVault, fundDeposit, token } = await setup();
      await fundDeposit(usd("USDC", 10_000n));
      await send(await fundVault.write.withdraw([usd("USDC", 1_000_000n), alice.account.address, 0n]));
      near(await (await token("USDC")).read.balanceOf([alice.account.address]), usd("USDC", 10_000n), 10n);
      assert.ok((await fundVault.read.totalValue()) < 10n, "only dust left");
    });

    it("withdraw reverts below minOut and on zero", async () => {
      const { fundVault, fundDeposit } = await setup();
      await assert.rejects(fundVault.write.withdraw([1n, alice.account.address, 0n]), /ZeroAmount/);
      await fundDeposit(usd("USDC", 10_000n));
      const amount = usd("USDC", 1_000n);
      await assert.rejects(fundVault.write.withdraw([amount, alice.account.address, amount]), /InsufficientOutput/);
      await assert.rejects(fundVault.write.withdraw([0n, alice.account.address, 0n]), /ZeroAmount/);
    });

    it("deposit swaps respect maxSlippageBps", async () => {
      const { fundVault, fundDeposit, token } = await setup();
      await assert.rejects(fundVault.write.setMaxSlippage([1_001n]), /SlippageTooHigh/);
      await send(await fundVault.write.setMaxSlippage([0n]));
      const usdc = await token("USDC");
      const amount = usd("USDC", 1_000n);
      await send(await usdc.write.mint([deployer.account.address, amount]));
      await send(await usdc.write.approve([fundVault.address, amount]));
      await assert.rejects(fundVault.write.deposit([amount]), "a swap with fees can't meet 0 slippage");
      await send(await fundVault.write.setMaxSlippage([50n]));
      await fundDeposit(amount);
    });

    it("only operators move funds or change weights; only admin manages config", async () => {
      const { fundVault, fundDeposit, vaultOf } = await setup();
      const asAlice = { account: alice.account };
      await assert.rejects(fundVault.write.deposit([1n], asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.setWeights([[10_000, 0, 0]], asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.rebalance(asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.withdraw([1n, alice.account.address, 0n], asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.setMaxSlippage([10n], asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.addAllocation([vaultOf("USDC")], asAlice), /AccessControlUnauthorizedAccount/);
      await assert.rejects(fundVault.write.addAllocation([vaultOf("USDC")]), /VaultExists/);
      await assert.rejects(fundVault.write.setWeights([[5000, 5000, 1]]), /BadWeights/);
      await assert.rejects(fundVault.write.setWeights([[5000, 5000]]), /BadWeights/);

      await send(await fundVault.write.grantRole([await fundVault.read.OPERATOR_ROLE(), relayer.account.address]));
      await fundDeposit(usd("USDC", 1_000n), relayer);
      await send(await fundVault.write.setWeights([[5000, 5000, 0]], { account: relayer.account }));
      await send(await fundVault.write.rebalance({ account: relayer.account }));
      await send(await fundVault.write.withdraw([usd("USDC", 100n), relayer.account.address, 0n], { account: relayer.account }));
      await assert.rejects(fundVault.write.setMaxSlippage([10n], { account: relayer.account }), /AccessControlUnauthorizedAccount/);
    });
  });
});
