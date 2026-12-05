import { concat, numberToHex, size, type Address, type Hex } from "viem";
import type { Viem } from "./defi.js";
import { vyperArtifact } from "./vyper.js";

export interface LocalFactories {
  yearnVaultFactory: Address;
  yearnVaultOriginal: Address;
  curveStableSwapNGFactory: Address;
  curveMath: Address;
  curveViews: Address;
  curvePoolBlueprint: Address;
}

/** EIP-5202 blueprint initcode: deploys `initcode` behind the 0xFE7100 preamble so it can't be called directly. */
export function blueprintInitcode(initcode: Hex): Hex {
  const body = concat(["0xfe7100", initcode]);
  const len = size(body);
  if (len > 0xffff) throw new Error("blueprint too large");
  return concat(["0x61", numberToHex(len, { size: 2 }), "0x3d81600a3d39f3", body]);
}

/**
 * Deploys the vendored Yearn V3 (v3.0.4) VaultFactory and Curve StableSwap-NG factory (with math, views and the
 * plain-pool blueprint) on the connected chain. Used by local tests in place of the Sepolia factories.
 */
export async function deployLocalFactories(viem: Viem): Promise<LocalFactories> {
  const publicClient = await viem.getPublicClient();
  const [wallet] = await viem.getWalletClients();
  const admin = wallet.account.address;

  const deploy = async (name: string, args: unknown[] = []) => {
    const a = vyperArtifact(name);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deployment failed`);
    return r.contractAddress;
  };
  const call = async (address: Address, name: string, functionName: string, args: unknown[]) => {
    const hash = await wallet.writeContract({ address, abi: vyperArtifact(name).abi, functionName, args });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${name}.${functionName} reverted`);
  };

  const yearnVaultOriginal = await deploy("VaultV3");
  const yearnVaultFactory = await deploy("VaultFactory", ["Yearn v3.0.4 Vault Factory", yearnVaultOriginal, admin]);

  const curveMath = await deploy("CurveStableSwapNGMath");
  const curveViews = await deploy("CurveStableSwapNGViews");
  const bpHash = await wallet.sendTransaction({ data: blueprintInitcode(vyperArtifact("CurveStableSwapNG").bytecode) });
  const bp = await publicClient.waitForTransactionReceipt({ hash: bpHash });
  if (bp.status !== "success" || !bp.contractAddress) throw new Error("CurveStableSwapNG blueprint deployment failed");
  const curvePoolBlueprint = bp.contractAddress;

  const curveStableSwapNGFactory = await deploy("CurveStableSwapFactoryNG", [admin, admin]);
  await call(curveStableSwapNGFactory, "CurveStableSwapFactoryNG", "set_pool_implementations", [0n, curvePoolBlueprint]);
  await call(curveStableSwapNGFactory, "CurveStableSwapFactoryNG", "set_math_implementation", [curveMath]);
  await call(curveStableSwapNGFactory, "CurveStableSwapFactoryNG", "set_views_implementation", [curveViews]);

  return { yearnVaultFactory, yearnVaultOriginal, curveStableSwapNGFactory, curveMath, curveViews, curvePoolBlueprint };
}
