import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const xfstests = fileURLToPath(new URL("../tests/xfstests/", import.meta.url));

// The real xfstests Makefile drives stub toolchain Makefiles. Each stub holds a
// lock on the shared toolchain/c tree while it "builds", so overlapping builds
// fail exactly as concurrent wasi-libc clones do on CI runners with -j2.
test("parallel helper staging never builds the shared C toolchain twice at once", () => {
	const dir = mkdtempSync(join(tmpdir(), "agentos-xfstests-order-"));
	try {
		const put = (name, contents) => {
			const path = join(dir, name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, contents);
		};
		for (const name of ["Makefile", "xfstests.pin"]) {
			put(`tests/xfstests/${name}`, readFileSync(join(xfstests, name)));
		}
		const build = (event) =>
			`\tmkdir "$(LOCK)"\n\techo ${event} >> "$(EVENTS)"\n\tsleep 0.5\n\trmdir "$(LOCK)"\n`;
		put(
			"toolchain/Makefile",
			`LOCK := $(CURDIR)/c/.busy\nEVENTS := $(CURDIR)/../events\ncommands:\n${build("commands")}`,
		);
		put(
			"toolchain/c/Makefile",
			`LOCK := $(CURDIR)/.busy\nEVENTS := $(CURDIR)/../../events\nsysroot:\n${build("sysroot")}build/%:\n\tmkdir -p build && touch $@\n`,
		);
		const result = spawnSync(
			"make",
			["--no-print-directory", "-j4", "-C", "tests/xfstests", "native-commands", "c-probes"],
			{
				cwd: dir,
				env: {
					...process.env,
					MAKEFLAGS: "",
					MFLAGS: "",
					MAKEOVERRIDES: "",
					GNUMAKEFLAGS: "",
					XFSTESTS_BUILD_NATIVE_COMMANDS: "1",
				},
				encoding: "utf8",
				timeout: 20_000,
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.deepEqual(readFileSync(join(dir, "events"), "utf8").trim().split("\n"), [
			"commands",
			"sysroot",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
