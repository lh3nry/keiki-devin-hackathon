/**
 * Compiles the vendored, unmodified Vyper sources under vyper/ (Yearn V3 v3.0.4 on vyper 0.3.7; Curve
 * StableSwap-NG, twocrypto-ng and tricrypto-ng on vyper 0.3.10) into JSON artifacts under vyper/build/.
 *
 * Hardhat 3 has no Vyper support, so each file is compiled on its own with the compiler its version pragma
 * names, honouring its own `pragma optimize`. Compilers are downloaded once into cache/vyper/ and checked
 * against pinned hashes; set VYPER_0_3_7 / VYPER_0_3_10 to use local binaries instead. PYTHONHASHSEED is
 * pinned because vyper 0.3.7 orders VaultFactory's internal functions by Python hash order.
 *
 * Usage: npm run build:vyper
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "vyper");
const OUT = path.join(SRC, "build");
const BIN_DIR = path.join(ROOT, "cache", "vyper");

const COMPILERS = {
	"0.3.7": {
		release: "v0.3.7/vyper.0.3.7%2Bcommit.6020b8bb",
		sha256: {
			darwin: "1be7332f6f5ddd672326bf5136855962fd85e8a951f62e7b148f536fe0b67df0",
			linux: "00fe707d385952d66c2eefd61fc4c69c293a1496a1618b463244dd985dc12540",
		},
	},
	"0.3.10": {
		release: "v0.3.10/vyper.0.3.10%2Bcommit.91361694",
		sha256: {
			darwin: "4cdefcafcd21a68cdd908346e1413f5777b5874fbd78bd97b9fb1a4d246a64c7",
			linux: "df50fe2d8f5c305abbefb589bcea14019dd3f1012ed1baa717035167a6ddc1c5",
		},
	},
};

async function compilerFor(version) {
	const override = process.env[`VYPER_${version.replaceAll(".", "_")}`];
	if (override) return override;

	const spec = COMPILERS[version];
	if (!spec) throw new Error(`no compiler pinned for vyper ${version}`);
	const platform = process.platform;
	const expected = spec.sha256[platform];
	if (!expected) throw new Error(`no vyper ${version} binary for ${platform}; set VYPER_${version.replaceAll(".", "_")}`);

	const bin = path.join(BIN_DIR, `vyper-${version}`);
	if (!existsSync(bin)) {
		const url = `https://github.com/vyperlang/vyper/releases/download/${spec.release}.${platform}`;
		console.log(`downloading vyper ${version} from ${url}`);
		const res = await fetch(url);
		if (!res.ok) throw new Error(`download failed: ${res.status} ${url}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		const actual = createHash("sha256").update(bytes).digest("hex");
		if (actual !== expected) throw new Error(`vyper ${version} hash mismatch: ${actual}`);
		mkdirSync(BIN_DIR, { recursive: true });
		writeFileSync(bin, bytes);
		chmodSync(bin, 0o755);
	}
	return bin;
}

function vyFiles(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const full = path.join(dir, e.name);
		if (e.isDirectory()) return full === OUT ? [] : vyFiles(full);
		return e.name.endsWith(".vy") ? [full] : [];
	});
}

mkdirSync(OUT, { recursive: true });

for (const full of vyFiles(SRC).sort()) {
	const source = readFileSync(full, "utf8");
	const version = source.match(/^#\s*(?:pragma\s+version|@version)\s+([\d.]+)/m)?.[1];
	if (!version) throw new Error(`${full}: no version pragma`);
	const optimize = source.match(/^#\s*pragma\s+optimize\s+(\w+)/m)?.[1];

	const vyper = await compilerFor(version);
	const args = ["-f", "combined_json"];
	if (optimize) args.push("--optimize", optimize);
	args.push(full);

	const combined = JSON.parse(execFileSync(vyper, args, { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONHASHSEED: "0" } }).toString());
	const file = path.basename(full);
	const compiled = combined[Object.keys(combined).find((k) => k.endsWith(file))];
	const name = file.replace(/\.vy$/, "");

	writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify({
		contractName: name,
		source: path.relative(ROOT, full),
		abi: compiled.abi,
		bytecode: compiled.bytecode,
		deployedBytecode: compiled.bytecode_runtime,
		vyperVersion: combined.version,
		optimize: optimize || "gas",
	}, null, 2) + "\n");

	console.log(`${name.padEnd(28)} vyper=${version.padEnd(7)} optimize=${(optimize || "gas").padEnd(8)} runtime=${(compiled.bytecode_runtime.length - 2) / 2}B`);
}
