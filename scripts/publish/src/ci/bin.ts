#!/usr/bin/env tsx
/**
 * CI entrypoint. Every workflow step calls exactly one subcommand.
 *
 * Each subcommand is a pure function of its flags — nothing orchestrates
 * other subcommands. The GitHub Actions workflow is the orchestrator.
 *
 * Subcommands accept inputs via flags AND will fall back to re-resolving
 * the `PublishContext` from env vars when flags aren't passed. The workflow
 * uses the `context-output` subcommand to resolve once and pin values as
 * job outputs, then passes those outputs to each subsequent step as flags.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { $ } from "execa";
import {
	releaseArtifactPrefix,
	releaseUserAgent,
} from "../lib/artifacts.js";
import {
	canPromoteLatest,
	resolveContext,
	validatePublishSha,
	validatePublishVersion,
	writeContextToGithubOutput,
	type Trigger,
} from "../lib/context.js";
import { createGhRelease, tagAndPush } from "../lib/git.js";
import { scoped } from "../lib/logger.js";
import { publishPackages } from "../lib/npm.js";
import { preparePackedNpm } from "../lib/packed-npm.ts";
import {
	assertDiscoverySanity,
	discoverPackages,
	sidecarPlatforms,
} from "../lib/packages.js";
import { copyPrefix, uploadDir } from "../lib/r2.js";
import {
	computeSidecarChecksums,
	stageSidecarAssets,
	writeSidecarChecksums,
} from "../lib/sidecar-assets.js";
import { stageSoftwareArtifacts } from "../lib/software-artifacts.js";
import {
	assertPublishableV8Source,
	discoverRustCrates,
	STANDALONE_RUST_CRATE_MANIFESTS,
} from "../lib/rust-crates.js";
import { bumpCargoVersions, bumpPackageJsons } from "../lib/version.js";
import {
	REHEARSAL_VERSION,
	rehearseCratePublish,
	stageCratesForPublish,
} from "../lib/crates-publish.js";

const log = scoped("ci");

function findRepoRoot(): string {
	if (process.env.GITHUB_WORKSPACE) return process.env.GITHUB_WORKSPACE;
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 10; i++) {
		try {
			readFileSync(join(dir, "pnpm-workspace.yaml"), "utf-8");
			return dir;
		} catch {
			dir = dirname(dir);
		}
	}
	throw new Error("could not locate repo root");
}

async function crateVersionExists(name: string, version: string): Promise<boolean> {
	const response = await fetch(
		`https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
		{
			headers: {
				"User-Agent": releaseUserAgent(),
			},
		},
	);
	if (response.status === 200) return true;
	if (response.status === 404) return false;
	throw new Error(
		`crates.io lookup failed for ${name}@${version}: ${response.status} ${response.statusText}`,
	);
}

async function waitForCrateVersion(
	name: string,
	version: string,
	timeoutSeconds: number,
): Promise<void> {
	const deadline = Date.now() + timeoutSeconds * 1000;
	while (Date.now() < deadline) {
		if (await crateVersionExists(name, version)) return;
		await sleep(10_000);
	}
	throw new Error(`timed out waiting for crates.io to index ${name}@${version}`);
}

async function cargoPublishWithRateLimitRetry(
	repoRoot: string,
	args: string[],
): Promise<void> {
	for (;;) {
		const result = await $({
			all: true,
			cwd: repoRoot,
			reject: false,
		})`cargo ${args}`;

		if (result.all) process.stdout.write(result.all);
		if (result.exitCode === 0) return;

		const retryAt = parseCratesIoRateLimitRetry(result.all ?? "");
		if (retryAt === undefined) {
			throw new Error(`cargo ${args.join(" ")} failed with exit code ${result.exitCode}`);
		}

		const waitMs = Math.max(retryAt.getTime() - Date.now() + 5_000, 10_000);
		log.info(`crates.io rate limited publish; retrying at ${retryAt.toISOString()}`);
		await sleep(waitMs);
	}
}

function parseCratesIoRateLimitRetry(output: string): Date | undefined {
	const match = output.match(/try again after (.+? GMT)/);
	if (!match) return undefined;
	const retryAt = new Date(match[1]);
	if (Number.isNaN(retryAt.getTime())) return undefined;
	return retryAt;
}

const program = new Command();
program.name("ci").description("CI subcommands for the publish flow");

// ---------------------------------------------------------------------------
// context-output — resolve once, write to $GITHUB_OUTPUT for downstream steps
// ---------------------------------------------------------------------------
program
	.command("context-output")
	.description("Resolve publish context and write to $GITHUB_OUTPUT")
	.option("--trigger <trigger>", "Override trigger (branch|release)")
	.option("--version <version>", "Override version")
	.option("--latest <bool>", "Override latest")
	.option("--branch <name>", "Override branch name")
	.action(async (opts) => {
		const overrides: Parameters<typeof resolveContext>[0] = {};
		if (opts.trigger) overrides.trigger = opts.trigger as Trigger;
		if (opts.version) overrides.version = opts.version;
		if (opts.latest !== undefined) overrides.latest = opts.latest === "true";
		if (opts.branch) overrides.branch = opts.branch;
		const ctx = await resolveContext(overrides);
		if (ctx.trigger === "release") assertPublishableV8Source(ctx.repoRoot);
		log.info(
			`resolved: trigger=${ctx.trigger} version=${ctx.version} npm_tag=${ctx.npmTag} sha=${ctx.sha} latest=${ctx.latest}${ctx.branch !== undefined ? ` branch=${ctx.branch}` : ""}`,
		);
		writeContextToGithubOutput(ctx);
	});

// ---------------------------------------------------------------------------
// bump-versions — rewrite package.jsons + Cargo.toml to a version
// ---------------------------------------------------------------------------
program
	.command("bump-versions")
	.description("Rewrite every publishable package.json and Cargo.toml to the given version")
	.option("--version <version>", "Version to write (defaults to resolved context)")
	.option(
		"--version-only",
		"Only rewrite version fields without publish-time dependency injection",
	)
	.option(
		"--repository <owner/repo>",
		"GitHub repository recorded in publish-time package metadata (defaults to GITHUB_REPOSITORY)",
	)
	.option("--dry-run", "Do not write, only report")
	.action(async (opts) => {
		const repoRoot = findRepoRoot();
		const ctx = await resolveContext();
		const version = validatePublishVersion(opts.version ?? ctx.version);
		await bumpPackageJsons(repoRoot, version, {
			dryRun: !!opts.dryRun,
			versionOnly: !!opts.versionOnly,
			repository: opts.repository ?? process.env.GITHUB_REPOSITORY,
		});
		await bumpCargoVersions(repoRoot, version, { dryRun: !!opts.dryRun });
	});

// ---------------------------------------------------------------------------
// publish-npm — parallel npm publish with retries
// ---------------------------------------------------------------------------
program
	.command("publish-npm")
	.description("Publish all discovered packages to npm")
	.option("--tag <tag>", "npm dist-tag (defaults to resolved context)")
	.option("--parallel <n>", "Max simultaneous publishes", "16")
	.option("--retries <n>", "Retries per package", "3")
	.option("--release-mode", "Fail if every package is already published")
	.option("--dry-run", "Pass --dry-run to npm publish (publishes nothing)")
	.action(async (opts) => {
		const repoRoot = findRepoRoot();
		let tag: string = opts.tag;
		let releaseMode: boolean | undefined = opts.releaseMode;
		if (!tag || releaseMode === undefined) {
			const ctx = await resolveContext();
			tag = tag ?? ctx.npmTag;
			if (opts.releaseMode === undefined) {
				releaseMode = ctx.trigger === "release";
			}
		}
		const packages = discoverPackages(repoRoot);
		assertDiscoverySanity(packages);
		await publishPackages(packages, {
			tag,
			parallel: Number(opts.parallel),
			retries: Number(opts.retries),
			releaseMode,
			dryRun: !!opts.dryRun,
		});
	});

program
	.command("prepare-packed-npm")
	.description("Pack publishable npm packages for the credential-scoped publish job")
	.requiredOption("--version <version>", "Expected packed version")
	.requiredOption("--output <dir>", "New artifact directory")
	.action(async (opts) => {
		const root = findRepoRoot();
		const packages = discoverPackages(root);
		assertDiscoverySanity(packages);
		await preparePackedNpm(packages, validatePublishVersion(opts.version), opts.output);
	});

// ---------------------------------------------------------------------------
// stage-crates / publish-crates — crates.io staging, rehearsal, and ordered,
// idempotent publish
// ---------------------------------------------------------------------------
program
	.command("stage-crates")
	.description("Stage the checkout for cargo publish (versions, V8 bridge, base filesystem)")
	.option("--version <version>", "Version to publish (defaults to resolved context)")
	.action(async (opts) => {
		const repoRoot = findRepoRoot();
		const version = validatePublishVersion(opts.version ?? (await resolveContext()).version);
		await stageCratesForPublish(repoRoot, version, {
			repository: process.env.GITHUB_REPOSITORY,
		});
	});

program
	.command("publish-crates")
	.description("Publish Rust crates to crates.io in dependency order")
	.option("--version <version>", "Version to publish (defaults to resolved context)")
	.option("--wait-seconds <n>", "Max wait for crates.io indexing per crate", "600")
	.option(
		"--rehearse",
		`Stage at ${REHEARSAL_VERSION}, package and verify every crate, and check the publish order; uploads nothing and rewrites versions in the checkout`,
	)
	.option("--jobs <n>", "Parallel cargo jobs for --rehearse verification")
	.option("--allow-dirty", "Pass --allow-dirty to cargo publish")
	.action(async (opts) => {
		const repoRoot = findRepoRoot();
		const crates = discoverRustCrates(repoRoot);
		if (crates.length === 0) {
			throw new Error("no publishable Rust crates discovered");
		}
		if (opts.rehearse) {
			await rehearseCratePublish(repoRoot, crates, {
				version: opts.version,
				repository: process.env.GITHUB_REPOSITORY,
				jobs: opts.jobs ? Number(opts.jobs) : undefined,
			});
			return;
		}

		const version = validatePublishVersion(opts.version ?? (await resolveContext()).version);
		const waitSeconds = Number(opts.waitSeconds);
		if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) {
			throw new Error("--wait-seconds must be a positive number");
		}

		assertPublishableV8Source(repoRoot);
		if (!process.env.CARGO_REGISTRY_TOKEN) {
			throw new Error("CARGO_REGISTRY_TOKEN must be set to publish crates");
		}

		for (const crate of crates) {
			if (await crateVersionExists(crate, version)) {
				log.info(`skipping ${crate}@${version}; already published`);
				continue;
			}

			log.info(`publishing ${crate}@${version}`);
			const standaloneManifest =
				STANDALONE_RUST_CRATE_MANIFESTS[
					crate as keyof typeof STANDALONE_RUST_CRATE_MANIFESTS
				];
			const args = standaloneManifest
				? ["publish", "--manifest-path", standaloneManifest]
				: ["publish", "-p", crate];
			if (opts.allowDirty) args.push("--allow-dirty");
			await cargoPublishWithRateLimitRetry(repoRoot, args);
			log.info(`waiting for crates.io to index ${crate}@${version}`);
			await waitForCrateVersion(crate, version, waitSeconds);
		}
	});

// ---------------------------------------------------------------------------
// software staging and generic R2 artifact-directory upload
// ---------------------------------------------------------------------------
program
	.command("stage-software")
	.description("Stage immutable .aospkg files and their manifest")
	.requiredOption("--output <dir>", "Local artifact directory to replace")
	.action((opts) => {
		const repoRoot = findRepoRoot();
		const result = stageSoftwareArtifacts(repoRoot, opts.output);
		log.info(
			`staged ${result.manifest.artifacts.length} software artifacts in ${result.outputDir}`,
		);
	});

// ---------------------------------------------------------------------------
// native sidecar checksums and release assets
// ---------------------------------------------------------------------------
program
	.command("sidecar-checksums")
	.description("Write sidecar-checksums.json into every package that downloads the sidecar")
	.requiredOption("--artifacts <dir>", "Directory holding the sidecar-<platform> workflow artifacts")
	.requiredOption("--version <version>", "Version the checksums belong to")
	.action(async (opts) => {
		const version = validatePublishVersion(opts.version);
		const checksums = await computeSidecarChecksums(opts.artifacts, sidecarPlatforms(), version);
		for (const path of await writeSidecarChecksums(findRepoRoot(), checksums)) {
			log.info(`wrote ${path}`);
		}
	});

program
	.command("stage-sidecar-assets")
	.description("Stage agentos-sidecar-<target> release assets and SHA256SUMS")
	.requiredOption("--artifacts <dir>", "Directory holding the sidecar-<platform> workflow artifacts")
	.requiredOption("--output <dir>", "Release asset directory")
	.requiredOption("--version <version>", "Release version")
	.action(async (opts) => {
		const version = validatePublishVersion(opts.version);
		const { assets } = await stageSidecarAssets(opts.artifacts, opts.output, sidecarPlatforms(), version);
		log.info(`staged ${Object.keys(assets).length} sidecar release assets in ${opts.output}`);
	});

program
	.command("upload-r2")
	.description("Upload an artifact directory to R2")
	.requiredOption("--source <dir>", "Local directory to upload")
	.option("--sha <sha>", "Full source commit SHA (defaults to resolved context)")
	.option("--name <name>", "R2 sub-path name", "sidecar")
	.action(async (opts) => {
		const sha = validatePublishSha(opts.sha ?? (await resolveContext()).sha);
		const prefix = releaseArtifactPrefix({ ref: sha, name: opts.name });
		await uploadDir(opts.source, prefix);
	});

// ---------------------------------------------------------------------------
// copy-r2 — copy {namespace}/{sha}/sidecar/ to {namespace}/{version}/sidecar/
// ---------------------------------------------------------------------------
program
	.command("copy-r2")
	.description("Copy R2 artifacts from {sha} to {version} (+latest)")
	.option("--sha <sha>", "Full source commit SHA (defaults to resolved context)")
	.option("--version <version>", "Target version (defaults to resolved context)")
	.option("--latest <bool>", "Also copy to /latest/ (defaults to resolved context)")
	.option("--name <name>", "R2 sub-path name", "sidecar")
	.action(async (opts) => {
		const ctx = await resolveContext();
		const sha = validatePublishSha(opts.sha ?? ctx.sha);
		const version = validatePublishVersion(opts.version ?? ctx.version);
		const latest = canPromoteLatest(version) &&
			(opts.latest !== undefined ? opts.latest === "true" : ctx.latest);
		const source = releaseArtifactPrefix({ ref: sha, name: opts.name });
		await copyPrefix(
			source,
			releaseArtifactPrefix({ ref: version, name: opts.name }),
		);
		if (latest) {
			await copyPrefix(
				source,
				releaseArtifactPrefix({ ref: "latest", name: opts.name }),
			);
		}
	});

// ---------------------------------------------------------------------------
// git-tag — force-create and push v{version}
// ---------------------------------------------------------------------------
program
	.command("git-tag")
	.description("Create and force-push v{version} tag")
	.option("--version <version>", "Version (defaults to resolved context)")
	.action(async (opts) => {
		const version = validatePublishVersion(opts.version ?? (await resolveContext()).version);
		await tagAndPush(version);
	});

// ---------------------------------------------------------------------------
// gh-release — create or update GitHub release for the version
// ---------------------------------------------------------------------------
program
	.command("gh-release")
	.description("Create or update GitHub release")
	.option("--version <version>", "Version (defaults to resolved context)")
	.action(async (opts) => {
		const version = validatePublishVersion(opts.version ?? (await resolveContext()).version);
		await createGhRelease(version);
	});

program.parseAsync(process.argv).catch((err) => {
	log.error(String(err?.stack ?? err));
	process.exit(1);
});
