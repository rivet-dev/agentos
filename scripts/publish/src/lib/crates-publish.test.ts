import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findCratePublishOrderProblems, purgeCachedOverlayCrates } from "./crates-publish.js";

function write(root: string, rel: string, contents: string) {
	const path = join(root, rel);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, contents);
}

function crate(root: string, name: string, extra = "") {
	write(
		root,
		`crates/${name}/Cargo.toml`,
		`[package]\nname = "${name}"\nversion.workspace = true\nedition = "2021"\nlicense = "MIT"\ndescription = "x"\n${extra}`,
	);
	write(root, `crates/${name}/src/lib.rs`, "");
}

// Real cargo packages a small workspace; the check reads the tarballs, as it
// does for the agentOS crates.
test("a crate listed before an optional agentOS dependency fails the rehearsal", () => {
	const root = mkdtempSync(join(tmpdir(), "publish-crate-order-"));
	try {
		write(
			root,
			"Cargo.toml",
			[
				"[workspace]",
				'members = ["crates/agentos-client", "crates/agentos-vm"]',
				'resolver = "2"',
				"[workspace.package]",
				'version = "0.0.0-rehearsal.0"',
				"[workspace.dependencies]",
				'agentos-client = { path = "crates/agentos-client", version = "0.0.0-rehearsal.0" }',
				"",
			].join("\n"),
		);
		crate(root, "agentos-client");
		crate(root, "agentos-vm", "[dependencies]\nagentos-client = { workspace = true, optional = true }\n");
		const order = ["agentos-vm", "agentos-client"];
		const targetDir = join(root, "target");
		execFileSync(
			"cargo",
			["package", "--offline", "--allow-dirty", "--no-verify", "-p", "agentos-vm", "-p", "agentos-client"],
			// Pipe stderr so a cargo failure reports its own message.
			{ cwd: root, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, CARGO_TARGET_DIR: targetDir } },
		);

		const problems = findCratePublishOrderProblems(root, order, "0.0.0-rehearsal.0", targetDir);

		assert.deepEqual(problems, [
			"agentos-vm depends on agentos-client (normal, optional), but agentos-client publishes later (position 2 > 1 in RUST_CRATE_ORDER); cargo publish -p agentos-vm cannot resolve it on crates.io",
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// CI keeps CARGO_HOME and the target directory across runs of different
// branches. A rehearsal must verify against the sources packaged in this run,
// not another run's crates at the same rehearsal version.
test("a repeated rehearsal at the same version verifies against the new sources", () => {
	const root = mkdtempSync(join(tmpdir(), "publish-crate-reuse-"));
	try {
		write(
			root,
			"Cargo.toml",
			[
				"[workspace]",
				'members = ["crates/agentos-contract", "crates/agentos-vm"]',
				'resolver = "2"',
				"[workspace.package]",
				'version = "0.0.0-rehearsal.0"',
				"",
			].join("\n"),
		);
		crate(root, "agentos-contract");
		crate(
			root,
			"agentos-vm",
			'[dependencies]\nagentos-contract = { path = "../agentos-contract", version = "0.0.0-rehearsal.0" }\n',
		);
		const order = ["agentos-contract", "agentos-vm"];
		const targetDir = join(root, "target");
		const cargoHome = join(root, "cargo-home");
		const rehearse = (field: string) => {
			write(root, "crates/agentos-contract/src/lib.rs", `pub struct Sleep { pub ${field}: u64 }\n`);
			write(
				root,
				"crates/agentos-vm/src/lib.rs",
				`pub fn sleep(s: agentos_contract::Sleep) -> u64 { s.${field} }\n`,
			);
			purgeCachedOverlayCrates(order, "0.0.0-rehearsal.0", targetDir, cargoHome);
			execFileSync("cargo", ["package", "--offline", "--allow-dirty", "-p", "agentos-contract", "-p", "agentos-vm"], {
				cwd: root,
				stdio: ["ignore", "ignore", "pipe"],
				env: { ...process.env, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: targetDir },
			});
		};

		rehearse("duration_ns");
		rehearse("duration_ms");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
