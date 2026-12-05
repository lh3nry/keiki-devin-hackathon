import type { network } from "hardhat";
import { maxUint256, parseAbi, parseEventLogs, zeroAddress, type Address, type Hash } from "viem";

export type Viem = Awaited<ReturnType<typeof network.connect>>["viem"];

export const YEARN_VAULT_FACTORY: Address = "0x310aC28ACF5E514abDbFF9Ab25e21f1bfe22bcAC"; // v3.1.0
export const CURVE_STABLESWAP_NG_FACTORY: Address = "0xfb37b8D939FFa77114005e61CFc2e543d6F49A81";

// Yearn V3 `Roles` enum values are 1 << index.
export const ROLES = {
  REPORTING_MANAGER: 1n << 5n,
  DEPOSIT_LIMIT_MANAGER: 1n << 8n,
  ALL: (1n << 14n) - 1n,
} as const;

export const TOKENS = [
  { key: "USDC", name: "Mock USDC", symbol: "USDC", decimals: 6, aprBps: 450 },
  { key: "USDT", name: "Mock USDT", symbol: "USDT", decimals: 6, aprBps: 600 },
  { key: "USDS", name: "Mock USDS", symbol: "USDS", decimals: 18, aprBps: 800 },
] as const;
export type TokenKey = (typeof TOKENS)[number]["key"];

export const CURVE_POOL = {
  name: "Keiki Mock USD 3pool",
  symbol: "kUSD3CRV",
  A: 200n,
  fee: 4_000_000n, // 0.04% (1e10 = 100%)
  offpegFeeMultiplier: 20_000_000_000n,
  maExpTime: 866n,
  implementationIdx: 0n,
} as const;

/** Target weights for the FundVault, in TOKENS order. */
export const DEFAULT_WEIGHTS_BPS = [3334, 3333, 3333];

export const yearnFactoryAbi = parseAbi([
  "function deploy_new_vault(address asset, string name, string symbol, address role_manager, uint256 profit_max_unlock_time) returns (address)",
  "event NewVault(address indexed vault_address, address indexed asset)",
]);

export const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function pricePerShare() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function profitMaxUnlockTime() view returns (uint256)",
  "function deposit_limit() view returns (uint256)",
  "function roles(address) view returns (uint256)",
  "function set_role(address account, uint256 role)",
  "function set_deposit_limit(uint256 deposit_limit)",
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
]);

export const curveFactoryAbi = parseAbi([
  "function deploy_plain_pool(string name, string symbol, address[] coins, uint256 A, uint256 fee, uint256 offpeg_fee_multiplier, uint256 ma_exp_time, uint256 implementation_idx, uint8[] asset_types, bytes4[] method_ids, address[] oracles) returns (address)",
  "function find_pool_for_coins(address from, address to) view returns (address)",
]);

export const curvePoolAbi = parseAbi([
  "function coins(uint256 i) view returns (address)",
  "function balances(uint256 i) view returns (uint256)",
  "function get_virtual_price() view returns (uint256)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) returns (uint256)",
  "function add_liquidity(uint256[] amounts, uint256 min_mint_amount) returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

export interface TokenDeployment {
  address: Address;
  decimals: number;
  aprBps: number;
  vault?: Address;
  vaultConfigured?: boolean;
}

export interface DefiDeployment {
  chainId: number;
  deployer: Address;
  yearnVaultFactory: Address;
  curveStableSwapNGFactory: Address;
  tokens: Partial<Record<TokenKey, TokenDeployment>>;
  yieldDistributor?: Address;
  curvePool?: { address: Address; coins: TokenKey[]; seeded?: boolean };
  fundVault?: { address: Address; weightsBps: number[] };
  demoDeposits?: boolean;
}

export interface DeployOptions {
  /** Yearn V3 VaultFactory to use (defaults to the official Sepolia v3.1.0 factory). */
  yearnVaultFactory?: Address;
  /** Curve StableSwap-NG factory to use (defaults to the official Sepolia factory). */
  curveStableSwapNGFactory?: Address;
  /** Resume from a previous (partial) deployment. */
  state?: DefiDeployment;
  /** Called after every completed step. */
  save?: (state: DefiDeployment) => void | Promise<void>;
  /** Whole tokens of each coin to seed the Curve pool with. */
  poolSeed?: bigint;
  /** Whole USDC the deployer deposits through the FundVault. */
  demoDeposit?: bigint;
  log?: (msg: string) => void;
}

export async function deployDefi(viem: Viem, opts: DeployOptions = {}): Promise<DefiDeployment> {
  const publicClient = await viem.getPublicClient();
  const [wallet] = await viem.getWalletClients();
  const deployer = wallet.account.address;
  const log = opts.log ?? (() => {});
  const s: DefiDeployment = opts.state ?? {
    chainId: await publicClient.getChainId(),
    deployer,
    yearnVaultFactory: opts.yearnVaultFactory ?? YEARN_VAULT_FACTORY,
    curveStableSwapNGFactory: opts.curveStableSwapNGFactory ?? CURVE_STABLESWAP_NG_FACTORY,
    tokens: {},
  };
  const save = async () => opts.save?.(s);
  const send = async (hash: Hash) => {
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
    return receipt;
  };
  const units = (key: TokenKey, whole: bigint) => whole * 10n ** BigInt(s.tokens[key]!.decimals);

  for (const t of TOKENS) {
    if (s.tokens[t.key]) continue;
    const token = await viem.deployContract("MockStablecoin", [t.name, t.symbol, t.decimals, deployer]);
    s.tokens[t.key] = { address: token.address, decimals: t.decimals, aprBps: t.aprBps };
    log(`${t.symbol}: ${token.address}`);
    await save();
  }

  if (!s.yieldDistributor) {
    const d = await viem.deployContract("YieldDistributor", [deployer]);
    s.yieldDistributor = d.address;
    log(`YieldDistributor: ${d.address}`);
    await save();
  }
  const distributor = await viem.getContractAt("YieldDistributor", s.yieldDistributor);

  for (const t of TOKENS) {
    const info = s.tokens[t.key]!;
    if (!info.vault) {
      const receipt = await send(
        await wallet.writeContract({
          address: s.yearnVaultFactory,
          abi: yearnFactoryAbi,
          functionName: "deploy_new_vault",
          args: [info.address, `Yearn Mock ${t.symbol} Vault`, `yv${t.symbol}`, deployer, 0n],
        }),
      );
      const [event] = parseEventLogs({ abi: yearnFactoryAbi, logs: receipt.logs, eventName: "NewVault" });
      info.vault = event.args.vault_address;
      log(`yv${t.symbol}: ${info.vault}`);
      await save();
    }
    if (!info.vaultConfigured) {
      const vault = info.vault;
      const token = await viem.getContractAt("MockStablecoin", info.address);
      await send(await wallet.writeContract({ address: vault, abi: vaultAbi, functionName: "set_role", args: [deployer, ROLES.ALL] }));
      await send(
        await wallet.writeContract({ address: vault, abi: vaultAbi, functionName: "set_role", args: [distributor.address, ROLES.REPORTING_MANAGER] }),
      );
      await send(await wallet.writeContract({ address: vault, abi: vaultAbi, functionName: "set_deposit_limit", args: [maxUint256] }));
      await send(await token.write.grantRole([await token.read.MINTER_ROLE(), distributor.address]));
      const [, , active] = await distributor.read.yieldOf([vault]);
      if (!active) await send(await distributor.write.addVault([vault, BigInt(t.aprBps)]));
      info.vaultConfigured = true;
      log(`yv${t.symbol} configured (APR ${t.aprBps} bps)`);
      await save();
    }
  }

  const keys = TOKENS.map((t) => t.key);
  const coins = keys.map((k) => s.tokens[k]!.address);
  if (!s.curvePool) {
    await send(
      await wallet.writeContract({
        address: s.curveStableSwapNGFactory,
        abi: curveFactoryAbi,
        functionName: "deploy_plain_pool",
        args: [
          CURVE_POOL.name,
          CURVE_POOL.symbol,
          coins,
          CURVE_POOL.A,
          CURVE_POOL.fee,
          CURVE_POOL.offpegFeeMultiplier,
          CURVE_POOL.maExpTime,
          CURVE_POOL.implementationIdx,
          coins.map(() => 0),
          coins.map(() => "0x00000000" as const),
          coins.map(() => zeroAddress),
        ],
      }),
    );
    const pool = await publicClient.readContract({
      address: s.curveStableSwapNGFactory,
      abi: curveFactoryAbi,
      functionName: "find_pool_for_coins",
      args: [coins[0], coins[1]],
    });
    if (pool === zeroAddress) throw new Error("Curve pool not found after deployment");
    s.curvePool = { address: pool, coins: [...keys] };
    log(`Curve pool: ${pool}`);
    await save();
  }

  if (!s.curvePool.seeded && opts.poolSeed) {
    const amounts = keys.map((k) => units(k, opts.poolSeed!));
    for (const [i, k] of keys.entries()) {
      const token = await viem.getContractAt("MockStablecoin", s.tokens[k]!.address);
      await send(await token.write.mint([deployer, amounts[i]]));
      await send(await token.write.approve([s.curvePool.address, amounts[i]]));
    }
    await send(
      await wallet.writeContract({ address: s.curvePool.address, abi: curvePoolAbi, functionName: "add_liquidity", args: [amounts, 0n] }),
    );
    s.curvePool.seeded = true;
    log(`Curve pool seeded with ${opts.poolSeed} of each coin`);
    await save();
  }

  if (!s.fundVault) {
    const fv = await viem.deployContract("FundVault", [
      deployer,
      s.tokens.USDC!.address,
      s.curvePool.address,
      s.yieldDistributor,
    ]);
    s.fundVault = { address: fv.address, weightsBps: [] };
    log(`FundVault: ${fv.address}`);
    await save();
  }
  const fundVault = await viem.getContractAt("FundVault", s.fundVault.address);
  if (!s.fundVault.weightsBps.length) {
    const existing = (await fundVault.read.allocations()).length;
    for (const [i, k] of keys.entries()) {
      if (i >= existing) await send(await fundVault.write.addAllocation([s.tokens[k]!.vault!]));
    }
    await send(await fundVault.write.setWeights([DEFAULT_WEIGHTS_BPS]));
    s.fundVault.weightsBps = [...DEFAULT_WEIGHTS_BPS];
    log(`FundVault weights: ${DEFAULT_WEIGHTS_BPS.join("/")} bps`);
    await save();
  }

  if (!s.demoDeposits && opts.demoDeposit) {
    const amount = units("USDC", opts.demoDeposit);
    const usdc = await viem.getContractAt("MockStablecoin", s.tokens.USDC!.address);
    await send(await usdc.write.mint([deployer, amount]));
    await send(await usdc.write.approve([fundVault.address, amount]));
    await send(await fundVault.write.deposit([amount]));
    s.demoDeposits = true;
    log(`Deposited ${opts.demoDeposit} USDC through the FundVault`);
    await save();
  }

  return s;
}
