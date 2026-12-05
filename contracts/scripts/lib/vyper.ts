import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi, Hex } from "viem";

const BUILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../vyper/build");

export type VyperArtifact = {
  contractName: string;
  source: string;
  abi: Abi;
  bytecode: Hex;
  deployedBytecode: Hex;
  vyperVersion: string;
  optimize: string;
};

/** Loads a compiled Vyper artifact (e.g. "VaultV3", "CurveStableSwapNG") from vyper/build/. */
export function vyperArtifact(name: string): VyperArtifact {
  return JSON.parse(readFileSync(path.join(BUILD, `${name}.json`), "utf8"));
}
