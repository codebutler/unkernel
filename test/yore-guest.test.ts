// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for the guest desktop integration scripts in guest/base/rootfs/:
//   1. apt-refresh lock safety (flock serialization, lslocks/lock pre-check, lock race deferral)
//   2. apt-refresh staleness check (update-success-stamp + *Release mtime, never lists dir mtime)
//   3. dbus-daemon supervision in yore-guest (nofork, stale socket cleanup, restart)
//   4. identity primary group rename alongside account rename (and warm-boot / conflict edge cases)
//   5. .legacy-bootordering marker and documentation
//   6. x11-tray-bridge dynamic DISPLAY resolution across late startup and display restarts
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootfs = path.join(root, "guest/base/rootfs");
const aptRefreshScript = path.join(rootfs, "usr/lib/kw/yore/apt-refresh");
const yoreGuestScript = path.join(rootfs, "etc/init.d/yore-guest");
const identityScript = path.join(rootfs, "usr/lib/kw/yore/identity");
const updateStampConf = path.join(rootfs, "etc/apt/apt.conf.d/95kw-update-stamp");
const legacyBootOrdering = path.join(rootfs, "etc/init.d/.legacy-bootordering");
const legacyBootOrderingLicense = path.join(rootfs, "etc/init.d/.legacy-bootordering.license");
const guestReadme = path.join(root, "guest/README.md");

function makeTempDir(t: { after(fn: () => unknown): void }, prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeExecutable(filePath: string, content: string): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, content, "utf8");
	chmodSync(filePath, 0o755);
}

async function listenUnix(t: { after(fn: () => unknown): void }, sockPath: string): Promise<Server> {
	mkdirSync(path.dirname(sockPath), { recursive: true });
	rmSync(sockPath, { force: true });
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	t.after(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(sockPath, { force: true });
	});
	return server;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10000, intervalMs = 50): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
	assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

function killGroup(pid: number | undefined): void {
	if (!pid) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already exited
		}
	}
}

describe("guest rootfs packaging & .legacy-bootordering documentation", () => {
	test("modified rootfs files pass stage.sh strip_header and POSIX sh syntax check", () => {
		for (const script of [aptRefreshScript, yoreGuestScript, identityScript]) {
			const syntax = spawnSync("sh", ["-n", script], { encoding: "utf8" });
			assert.equal(syntax.status, 0, `${script} syntax error: ${syntax.stderr}`);
		}
		// Reproduce guest/lib/stage.sh's strip_header awk contract on every managed file.
		const stripAwk = `
			NR == 1 && /^#!/ { print; next }
			state == 0 && /^(#|\\/\\/)( |$)/ { hdr = 1; next }
			state == 0 && hdr && /^$/ { state = 1; next }
			state == 0 { exit 1 }
			{ print }
			END { if (!state) exit 1 }
		`;
		for (const file of [aptRefreshScript, yoreGuestScript, identityScript, updateStampConf]) {
			const res = spawnSync("awk", [stripAwk, file], { encoding: "utf8" });
			assert.equal(res.status, 0, `${file} failed strip_header`);
			assert.ok(res.stdout.trim().length > 0, `${file} stripped output is empty`);
			assert.doesNotMatch(res.stdout, /SPDX-License-Identifier/);
		}
		const conf = readFileSync(updateStampConf, "utf8");
		assert.match(conf, /APT::Update::Post-Invoke-Success/);
		assert.match(conf, /\/var\/lib\/apt\/periodic\/update-success-stamp/);
	});

	test(".legacy-bootordering marker and documentation explain why it exists and what breaks without it", () => {
		assert.ok(existsSync(legacyBootOrdering), ".legacy-bootordering must exist");
		assert.equal(statSync(legacyBootOrdering).size, 0, ".legacy-bootordering must stay an empty marker file");

		const licenseDoc = readFileSync(legacyBootOrderingLicense, "utf8");
		assert.match(licenseDoc, /SPDX-License-Identifier: GPL-2\.0-or-later/);
		assert.match(licenseDoc, /startpar/);
		assert.match(licenseDoc, /\.depend\.start/);
		assert.match(licenseDoc, /CONCURRENCY=none/);
		assert.match(licenseDoc, /S90yore-guest/);

		const initDoc = readFileSync(yoreGuestScript, "utf8");
		assert.match(initDoc, /\.legacy-bootordering/);
		assert.match(initDoc, /startpar/);

		const readmeDoc = readFileSync(guestReadme, "utf8");
		assert.match(readmeDoc, /\.legacy-bootordering/);
		assert.match(readmeDoc, /startpar/);
		assert.match(readmeDoc, /S90yore-guest/);
	});
});

describe("apt-refresh staleness and lock safety", () => {
	function setupAptEnv(t: { after(fn: () => unknown): void }, opts?: {
		hasRoute?: boolean;
		lslocksOutput?: string;
		aptBehavior?: string;
		flockBusy?: boolean;
	}) {
		const dir = makeTempDir(t, "unkernel-apt-refresh-");
		const bin = path.join(dir, "bin");
		const lists = path.join(dir, "lists");
		const stamp = path.join(dir, "periodic/update-success-stamp");
		const refreshLock = path.join(dir, "run/kw-apt-refresh.lock");
		const listsLock = path.join(lists, "lock");
		const dpkgLock = path.join(dir, "dpkg/lock-frontend");
		const aptLog = path.join(dir, "apt-calls.log");
		mkdirSync(bin, { recursive: true });
		mkdirSync(lists, { recursive: true });

		writeExecutable(
			path.join(bin, "ip"),
			`#!/bin/sh\n${opts?.hasRoute === false ? "exit 0" : 'echo "default via 10.0.2.2 dev eth0"'}\n`,
		);
		writeExecutable(
			path.join(bin, "lslocks"),
			`#!/bin/sh\nprintf '%s' ${JSON.stringify(opts?.lslocksOutput ?? "")}\n`,
		);
		writeExecutable(
			path.join(bin, "flock"),
			opts?.flockBusy
				? "#!/bin/sh\nexit 1\n"
				: "#!/bin/sh\nexit 0\n",
		);
		writeExecutable(
			path.join(bin, "apt-get"),
			`#!/bin/sh\necho "$*" >> ${JSON.stringify(aptLog)}\n${opts?.aptBehavior ?? "exit 0"}\n`,
		);

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			KW_APT_LISTS: lists,
			KW_APT_STAMP: stamp,
			KW_APT_REFRESH_LOCK: refreshLock,
			KW_APT_LOCK_FILES: `${listsLock} ${dpkgLock}`,
			KW_APT_MAX_AGE_MIN: "10080",
		};
		return { dir, lists, stamp, refreshLock, listsLock, dpkgLock, aptLog, env };
	}

	function setOld(filePath: string, daysAgo = 14): void {
		const past = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
		utimesSync(filePath, past, past);
	}

	test("refreshes when lists directory mtime is fresh but Release files are stale (ignores dir mtime)", (t) => {
		const ctx = setupAptEnv(t);
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);
		// Bump lists directory mtime to now (e.g. from a lock or failed partial operation).
		const now = new Date();
		utimesSync(ctx.lists, now, now);

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.equal(readFileSync(ctx.aptLog, "utf8").trim(), "-o Acquire::Retries=1 -o DPkg::Lock::Timeout=0 update");
		assert.ok(existsSync(ctx.stamp), "successful refresh creates update-success-stamp");
	});

	test("ignores fresh files inside lists/partial/ and does not write stamp on failed update", (t) => {
		const ctx = setupAptEnv(t, {
			aptBehavior: `mkdir -p ${JSON.stringify(path.join("${KW_APT_LISTS}", "partial"))}; echo "E: network error" >&2; exit 100`,
		});
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);
		const partialDir = path.join(ctx.lists, "partial");
		mkdirSync(partialDir, { recursive: true });
		writeFileSync(path.join(partialDir, "deb.debian.org_debian_dists_trixie_InRelease"), "partial");

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 100);
		assert.ok(!existsSync(ctx.stamp), "failed refresh must not create update-success-stamp");
		// A second run must still consider lists stale even though lists dir mtime was bumped.
		const res2 = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res2.status, 100);
		assert.equal(readFileSync(ctx.aptLog, "utf8").trim().split("\n").length, 2);
	});

	test("skips refresh when a top-level Release file is fresh (freshly built image without stamp)", (t) => {
		const ctx = setupAptEnv(t);
		writeFileSync(path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease"), "release");

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.ok(!existsSync(ctx.aptLog), "apt-get must not run when Release is fresh");
	});

	test("skips refresh when update-success-stamp is fresh and lists exist (even if Release is older)", (t) => {
		const ctx = setupAptEnv(t);
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 30);
		mkdirSync(path.dirname(ctx.stamp), { recursive: true });
		writeFileSync(ctx.stamp, "");

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.ok(!existsSync(ctx.aptLog), "apt-get must not run when stamp is fresh and Release exists");
	});

	test("refreshes when stamp is fresh but Release files were cleared", (t) => {
		const ctx = setupAptEnv(t);
		mkdirSync(path.dirname(ctx.stamp), { recursive: true });
		writeFileSync(ctx.stamp, "");

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.ok(existsSync(ctx.aptLog), "apt-get must run when lists are empty");
	});

	test("defers with exit 75 when another apt process holds /var/lib/apt/lists/lock", (t) => {
		const ctx = setupAptEnv(t);
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);
		// Report the lists lock as held by lslocks.
		writeExecutable(path.join(ctx.dir, "bin/lslocks"), `#!/bin/sh\necho ${JSON.stringify(ctx.listsLock)}\n`);

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 75);
		assert.ok(!existsSync(ctx.aptLog), "apt-get must not be invoked while lists lock is held");
		assert.ok(!existsSync(ctx.stamp), "stamp must not be written when deferred");
	});

	test("defers with exit 75 when dpkg lock-frontend is held", (t) => {
		const ctx = setupAptEnv(t);
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);
		writeExecutable(path.join(ctx.dir, "bin/lslocks"), `#!/bin/sh\necho ${JSON.stringify(ctx.dpkgLock)}\n`);

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 75);
		assert.ok(!existsSync(ctx.aptLog), "apt-get must not be invoked while dpkg lock is held");
	});

	test("defers with exit 75 when concurrent apt-refresh already holds refresh flock", (t) => {
		const ctx = setupAptEnv(t, { flockBusy: true });
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 75);
		assert.ok(!existsSync(ctx.aptLog));
	});

	test("defers with exit 75 if apt-get loses a narrow TOCTOU lock race", (t) => {
		const ctx = setupAptEnv(t, {
			aptBehavior: 'echo "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 42 (apt-get)" >&2; exit 100',
		});
		const rel = path.join(ctx.lists, "deb.debian.org_debian_dists_trixie_InRelease");
		writeFileSync(rel, "release");
		setOld(rel, 14);

		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 75);
		assert.ok(!existsSync(ctx.stamp), "stamp must not be touched after lock race");
	});

	test("exits 0 without running apt-get when offline (no default route)", (t) => {
		const ctx = setupAptEnv(t, { hasRoute: false });
		const res = spawnSync("sh", [aptRefreshScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0);
		assert.ok(!existsSync(ctx.aptLog));
	});
});

describe("identity primary group rename", () => {
	function setupIdentityEnv(t: { after(fn: () => unknown): void }, state: {
		cmdline: string;
		passwd: Array<{ name: string; uid: number; gid: number }>;
		groups: Array<{ name: string; gid: number }>;
		existingHomes?: string[];
		subuid?: string;
		subgid?: string;
	}) {
		const dir = makeTempDir(t, "unkernel-identity-");
		const bin = path.join(dir, "bin");
		const stateDir = path.join(dir, "state");
		const homeRoot = path.join(dir, "home");
		const sudoersDir = path.join(dir, "sudoers.d");
		const cmdlineFile = path.join(dir, "cmdline");
		const defaultUserFile = path.join(dir, "kw-default-user");
		const hostnameFile = path.join(dir, "hostname");
		const hostsFile = path.join(dir, "hosts");
		const subuidFile = path.join(dir, "subuid");
		const subgidFile = path.join(dir, "subgid");
		const callsLog = path.join(dir, "calls.log");
		mkdirSync(bin, { recursive: true });
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(homeRoot, { recursive: true });
		writeFileSync(cmdlineFile, state.cmdline);
		writeFileSync(hostsFile, "127.0.0.1\tlocalhost\n127.0.1.1\tunkernel\n");
		if (state.subuid !== undefined) writeFileSync(subuidFile, state.subuid);
		if (state.subgid !== undefined) writeFileSync(subgidFile, state.subgid);
		for (const h of state.existingHomes ?? []) mkdirSync(path.join(homeRoot, h), { recursive: true });

		const passwdDb = path.join(stateDir, "passwd");
		const groupDb = path.join(stateDir, "group");
		writeFileSync(
			passwdDb,
			state.passwd.map((u) => `${u.name}:x:${u.uid}:${u.gid}::${homeRoot}/${u.name}:/bin/bash`).join("\n") + "\n",
		);
		writeFileSync(
			groupDb,
			state.groups.map((g) => `${g.name}:x:${g.gid}:`).join("\n") + "\n",
		);

		writeExecutable(
			path.join(bin, "getent"),
			`#!/bin/sh
db=$1 key=$2
file=${JSON.stringify(stateDir)}/$db
case $key in
''|*[!0-9]*) awk -F: -v k="$key" '$1 == k { print; f = 1; exit } END { exit !f }' "$file" ;;
*)           awk -F: -v k="$key" '$3 == k { print; f = 1; exit } END { exit !f }' "$file" ;;
esac
`,
		);
		writeExecutable(
			path.join(bin, "id"),
			`#!/bin/sh
flag=$1 name=$2
file=${JSON.stringify(passwdDb)}
case $flag in
-u) awk -F: -v k="$name" '$1 == k { print $3; f = 1; exit } END { exit !f }' "$file" ;;
-g) awk -F: -v k="$name" '$1 == k { print $4; f = 1; exit } END { exit !f }' "$file" ;;
*) exit 1 ;;
esac
`,
		);
		writeExecutable(
			path.join(bin, "usermod"),
			`#!/bin/sh
echo "usermod $*" >> ${JSON.stringify(callsLog)}
new= home= move=
while [ $# -gt 1 ]; do
	case $1 in
	-l) new=$2; shift 2 ;;
	-d) home=$2; shift 2 ;;
	-m) move=1; shift ;;
	*) shift ;;
	esac
done
old=$1
file=${JSON.stringify(passwdDb)}
awk -F: -v OFS=: -v o="$old" -v n="$new" -v h="$home" '$1 == o { $1 = n; $6 = h } { print }' "$file" > "$file.tmp"
mv "$file.tmp" "$file"
if [ -n "$move" ] && [ -d "${homeRoot}/$old" ] && [ ! -e "$home" ]; then
	mv "${homeRoot}/$old" "$home"
fi
`,
		);
		writeExecutable(
			path.join(bin, "groupmod"),
			`#!/bin/sh
echo "groupmod $*" >> ${JSON.stringify(callsLog)}
new=
while [ $# -gt 1 ]; do
	case $1 in
	-n) new=$2; shift 2 ;;
	*) shift ;;
	esac
done
old=$1
file=${JSON.stringify(groupDb)}
awk -F: -v OFS=: -v o="$old" -v n="$new" '$1 == o { $1 = n } { print }' "$file" > "$file.tmp"
mv "$file.tmp" "$file"
`,
		);
		writeExecutable(
			path.join(bin, "hostname"),
			`#!/bin/sh\necho "hostname $*" >> ${JSON.stringify(callsLog)}\n`,
		);

		const env: NodeJS.ProcessEnv = {
			...process.env,
			KW_IDENTITY_PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin`,
			KW_PROC_CMDLINE: cmdlineFile,
			KW_DEFAULT_USER_FILE: defaultUserFile,
			KW_SUDOERS_DIR: sudoersDir,
			KW_HOSTNAME_FILE: hostnameFile,
			KW_HOSTS_FILE: hostsFile,
			KW_SUBUID_FILE: subuidFile,
			KW_SUBGID_FILE: subgidFile,
			KW_HOME_ROOT: homeRoot,
		};
		return {
			dir,
			passwdDb,
			groupDb,
			defaultUserFile,
			sudoersDir,
			hostnameFile,
			hostsFile,
			subuidFile,
			subgidFile,
			callsLog,
			env,
		};
	}

	test("renames both user account and primary group (gid 1000), plus subuid/subgid and sudoers", (t) => {
		const ctx = setupIdentityEnv(t, {
			cmdline: "console=hvc0 yore.user=alice yore.host=workstation\n",
			passwd: [
				{ name: "root", uid: 0, gid: 0 },
				{ name: "user", uid: 1000, gid: 1000 },
			],
			groups: [
				{ name: "root", gid: 0 },
				{ name: "user", gid: 1000 },
			],
			existingHomes: ["user"],
			subuid: "user:100000:65536\n",
			subgid: "user:100000:65536\n",
		});

		const res = spawnSync("sh", [identityScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.equal(readFileSync(ctx.defaultUserFile, "utf8").trim(), "alice");
		assert.match(readFileSync(ctx.passwdDb, "utf8"), /^alice:x:1000:1000:/m);
		assert.match(readFileSync(ctx.groupDb, "utf8"), /^alice:x:1000:/m);
		assert.doesNotMatch(readFileSync(ctx.groupDb, "utf8"), /^user:/m);
		assert.equal(readFileSync(ctx.subuidFile, "utf8"), "alice:100000:65536\n");
		assert.equal(readFileSync(ctx.subgidFile, "utf8"), "alice:100000:65536\n");
		assert.equal(
			readFileSync(path.join(ctx.sudoersDir, "kw-user"), "utf8"),
			"alice ALL=(ALL:ALL) NOPASSWD: ALL\n",
		);
		assert.equal(readFileSync(ctx.hostnameFile, "utf8").trim(), "workstation");
		assert.match(readFileSync(ctx.hostsFile, "utf8"), /^127\.0\.1\.1\tworkstation$/m);

		// Repeated warm boot with same yore.user=alice is a clean no-op for usermod/groupmod.
		writeFileSync(ctx.callsLog, "");
		const res2 = spawnSync("sh", [identityScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res2.status, 0, res2.stderr);
		const warmCalls = readFileSync(ctx.callsLog, "utf8");
		assert.doesNotMatch(warmCalls, /usermod/);
		assert.doesNotMatch(warmCalls, /groupmod/);
	});

	test("repairs primary group still named user on warm boot of an already-renamed account", (t) => {
		const ctx = setupIdentityEnv(t, {
			cmdline: "console=hvc0 yore.user=alice\n",
			passwd: [
				{ name: "root", uid: 0, gid: 0 },
				{ name: "alice", uid: 1000, gid: 1000 },
			],
			groups: [
				{ name: "root", gid: 0 },
				{ name: "user", gid: 1000 },
			],
			existingHomes: ["alice"],
		});

		const res = spawnSync("sh", [identityScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.match(readFileSync(ctx.groupDb, "utf8"), /^alice:x:1000:/m);
		const calls = readFileSync(ctx.callsLog, "utf8");
		assert.doesNotMatch(calls, /usermod/);
		assert.match(calls, /groupmod -n alice user/);
	});

	test("warns and keeps primary group when target group name already exists", (t) => {
		const ctx = setupIdentityEnv(t, {
			cmdline: "console=hvc0 yore.user=staff\n",
			passwd: [
				{ name: "root", uid: 0, gid: 0 },
				{ name: "user", uid: 1000, gid: 1000 },
			],
			groups: [
				{ name: "root", gid: 0 },
				{ name: "staff", gid: 50 },
				{ name: "user", gid: 1000 },
			],
			existingHomes: ["user"],
		});

		const res = spawnSync("sh", [identityScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stderr, /cannot rename group user to staff; keeping user/);
		assert.equal(readFileSync(ctx.defaultUserFile, "utf8").trim(), "staff");
		assert.match(readFileSync(ctx.groupDb, "utf8"), /^staff:x:50:/m);
		assert.match(readFileSync(ctx.groupDb, "utf8"), /^user:x:1000:/m);
		assert.doesNotMatch(readFileSync(ctx.callsLog, "utf8"), /groupmod/);
	});

	test("does not rename primary group when account primary gid is not 1000", (t) => {
		const ctx = setupIdentityEnv(t, {
			cmdline: "console=hvc0 yore.user=alice\n",
			passwd: [
				{ name: "root", uid: 0, gid: 0 },
				{ name: "user", uid: 1000, gid: 100 },
			],
			groups: [
				{ name: "root", gid: 0 },
				{ name: "users", gid: 100 },
			],
			existingHomes: ["user"],
		});

		const res = spawnSync("sh", [identityScript], { env: ctx.env, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.match(readFileSync(ctx.groupDb, "utf8"), /^users:x:100:/m);
		assert.doesNotMatch(readFileSync(ctx.callsLog, "utf8"), /groupmod/);
	});
});

describe("yore-guest supervision: dbus-daemon, x11-tray-bridge dynamic DISPLAY, and apt deferral", () => {
	function setupYoreGuestEnv(t: { after(fn: () => unknown): void }) {
		const dir = makeTempDir(t, "unkernel-yore-guest-");
		const bin = path.join(dir, "bin");
		const yoreDir = path.join(dir, "yore");
		const logsDir = path.join(dir, "logs");
		const runtimeDir = path.join(dir, "run-user-1000");
		const x11SockDir = path.join(dir, "x11-unix");
		const cmdlineFile = path.join(dir, "cmdline");
		const uptimeFile = path.join(dir, "uptime");
		const defaultUserFile = path.join(dir, "kw-default-user");
		const fakeXwayland = path.join(dir, "Xwayland");
		mkdirSync(bin, { recursive: true });
		mkdirSync(yoreDir, { recursive: true });
		mkdirSync(x11SockDir, { recursive: true });
		writeFileSync(cmdlineFile, "console=hvc0 yore.user=alice\n");
		writeFileSync(uptimeFile, "100.00 100.00\n");
		writeFileSync(defaultUserFile, "alice\n");

		// Stub install, id, runuser so yore-guest runs unprivileged on macOS and Linux.
		writeExecutable(
			path.join(bin, "install"),
			`#!/bin/sh
# Minimal stub for: install -d -m 700 -o user -g gid DIR
for last; do :; done
mkdir -p "$last"
`,
		);
		writeExecutable(
			path.join(bin, "id"),
			"#!/bin/sh\necho 1000\n",
		);
		writeExecutable(
			path.join(bin, "runuser"),
			`#!/bin/sh
while [ $# -gt 0 ]; do
	case $1 in
	--) shift; break ;;
	-u) shift 2 ;;
	*) shift ;;
	esac
done
exec "$@"
`,
		);
		writeExecutable(path.join(bin, "dbus-uuidgen"), "#!/bin/sh\nexit 0\n");

		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			KW_YORE_DIR: yoreDir,
			KW_YORE_LOGS: logsDir,
			KW_PROC_CMDLINE: cmdlineFile,
			KW_PROC_UPTIME: uptimeFile,
			KW_DEFAULT_USER_FILE: defaultUserFile,
			KW_XDG_RUNTIME_DIR: runtimeDir,
			KW_X11_SOCK_DIR: x11SockDir,
			KW_XWAYLAND: fakeXwayland,
			KW_DBUS_POLL_SECS: "0.1",
			KW_X11_POLL_SECS: "0.1",
			KW_APT_BOOT_DELAY_SECS: "0",
			KW_APT_DEFER_DELAY_SECS: "0.2",
			KW_APT_INTERVAL_SECS: "60",
			KW_SUPERVISE_MAX_DELAY_SECS: "1",
			KW_SUPERVISE_STABLE_SECS: "60",
		};
		delete env.DISPLAY;
		return { dir, bin, yoreDir, logsDir, runtimeDir, x11SockDir, fakeXwayland, env };
	}

	test("supervises dbus-daemon with --nofork --nopidfile, removes stale socket, restarts on exit, and starts SNI once bus exists", async (t) => {
		const ctx = setupYoreGuestEnv(t);
		const dbusLog = path.join(ctx.dir, "dbus-runs.log");
		const sniLog = path.join(ctx.dir, "sni-runs.log");
		const crashTrigger = path.join(ctx.dir, "dbus-crash-1");
		const busSock = path.join(ctx.runtimeDir, "bus");

		// Pre-create a stale non-socket file at the bus path to verify cleanup before start.
		mkdirSync(ctx.runtimeDir, { recursive: true });
		writeFileSync(busSock, "stale");

		// Fake dbus-daemon: records args, checks stale file was removed, binds a real Unix socket via node,
		// exits on run 1 when crashTrigger appears so supervisor must restart it, then stays up on run 2.
		writeExecutable(
			path.join(ctx.bin, "dbus-daemon"),
			`#!/bin/sh
echo "args=$* stale_exists=$([ -e ${JSON.stringify(busSock)} ] && echo yes || echo no)" >> ${JSON.stringify(dbusLog)}
count=$(wc -l < ${JSON.stringify(dbusLog)} | tr -d ' ')
node -e '
const fs = require("node:fs");
const net = require("node:net");
const sock = process.argv[1];
const trigger = process.argv[2];
const s = net.createServer();
s.listen(sock);
if (trigger) {
  const iv = setInterval(() => {
    if (fs.existsSync(trigger)) {
      clearInterval(iv);
      s.close(() => process.exit(1));
    }
  }, 25);
} else {
  setTimeout(() => s.close(() => process.exit(0)), 10000);
}
' ${JSON.stringify(busSock)} "$([ "$count" -eq 1 ] && printf %s ${JSON.stringify(crashTrigger)} || printf '')"
`,
		);
		writeExecutable(
			path.join(ctx.yoreDir, "guest-status-notifier"),
			`#!/bin/sh
echo "sni bus_sock=$([ -S ${JSON.stringify(busSock)} ] && echo socket || echo missing) addr=$DBUS_SESSION_BUS_ADDRESS" >> ${JSON.stringify(sniLog)}
sleep 10
`,
		);

		const child = spawn("sh", [yoreGuestScript, "start"], {
			env: ctx.env,
			detached: true,
			stdio: "ignore",
		});
		t.after(() => killGroup(child.pid));

		// First wait until dbus-daemon run 1 and SNI are both up against the live socket.
		await waitFor(
			() => existsSync(dbusLog) && existsSync(sniLog) && readFileSync(sniLog, "utf8").trim().length > 0,
			5000,
		);
		assert.match(
			readFileSync(sniLog, "utf8"),
			new RegExp(`sni bus_sock=socket addr=unix:path=${busSock.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
		);

		// Crash dbus-daemon run 1 and verify supervisor cleans up and restarts run 2.
		writeFileSync(crashTrigger, "crash");
		await waitFor(() => readFileSync(dbusLog, "utf8").trim().split("\n").length >= 2, 10000);

		const dbusLines = readFileSync(dbusLog, "utf8").trim().split("\n");
		assert.ok(dbusLines.length >= 2, `expected dbus-daemon restart, got:\n${dbusLines.join("\n")}`);
		for (const line of dbusLines) {
			assert.match(line, /--session/);
			assert.match(line, /--nofork/);
			assert.match(line, /--nopidfile/);
			assert.doesNotMatch(line, /--fork(?:\s|$)/);
			assert.match(line, /stale_exists=no/);
		}
	});

	test("x11-tray-bridge waits for late Xwayland/display and picks up a new DISPLAY after restart", async (t) => {
		const ctx = setupYoreGuestEnv(t);
		const trayLog = path.join(ctx.dir, "tray-runs.log");
		const exitTrigger = path.join(ctx.dir, "tray-exit-1");

		writeExecutable(
			path.join(ctx.yoreDir, "x11-tray-bridge"),
			`#!/bin/sh
echo "DISPLAY=$DISPLAY" >> ${JSON.stringify(trayLog)}
if [ "$DISPLAY" = ":1" ]; then
	while [ ! -e ${JSON.stringify(exitTrigger)} ]; do sleep 0.05; done
	exit 1
fi
sleep 5
`,
		);

		const child = spawn("sh", [yoreGuestScript, "start"], {
			env: ctx.env,
			detached: true,
			stdio: "ignore",
		});
		t.after(() => killGroup(child.pid));

		// Give yore-guest a moment with no wayland-0.x11 and no Xwayland; tray must not have started yet.
		await new Promise((r) => setTimeout(r, 300));
		assert.ok(!existsSync(trayLog), "tray bridge should wait until display and Xwayland exist");

		// Malformed display string must be ignored even with Xwayland present.
		writeExecutable(ctx.fakeXwayland, "#!/bin/sh\nexit 0\n");
		writeFileSync(path.join(ctx.runtimeDir, "wayland-0.x11"), ":1/../evil\n");
		await new Promise((r) => setTimeout(r, 250));
		assert.ok(!existsSync(trayLog), "malformed display must not launch tray bridge");

		// Now publish display :1 and create its Unix socket -> tray bridge starts with DISPLAY=:1.
		const srv1 = await listenUnix(t, path.join(ctx.x11SockDir, "X1"));
		writeFileSync(path.join(ctx.runtimeDir, "wayland-0.x11"), ":1\n");
		await waitFor(() => existsSync(trayLog) && readFileSync(trayLog, "utf8").includes("DISPLAY=:1"), 5000);

		// Simulate Xwayland/wlandr restarting on display :2: close X1, create X2, update wayland-0.x11,
		// and trigger the first tray-bridge instance to exit (as Xlib does on X disconnect).
		await new Promise<void>((resolve) => srv1.close(() => resolve()));
		rmSync(path.join(ctx.x11SockDir, "X1"), { force: true });
		await listenUnix(t, path.join(ctx.x11SockDir, "X2"));
		writeFileSync(path.join(ctx.runtimeDir, "wayland-0.x11"), ":2\n");
		writeFileSync(exitTrigger, "go");

		await waitFor(() => existsSync(trayLog) && readFileSync(trayLog, "utf8").includes("DISPLAY=:2"), 8000);
		const runs = readFileSync(trayLog, "utf8").trim().split("\n");
		assert.deepEqual(runs.slice(0, 2), ["DISPLAY=:1", "DISPLAY=:2"]);
	});

	test("yore-guest retries deferred apt-refresh (exit 75) after apt_defer_delay instead of apt_interval", async (t) => {
		const ctx = setupYoreGuestEnv(t);
		const aptRuns = path.join(ctx.dir, "apt-runs.log");
		writeExecutable(
			path.join(ctx.yoreDir, "apt-refresh"),
			`#!/bin/sh
echo "run" >> ${JSON.stringify(aptRuns)}
count=$(wc -l < ${JSON.stringify(aptRuns)} | tr -d ' ')
if [ "$count" -eq 1 ]; then exit 75; fi
exit 0
`,
		);

		const child = spawn("sh", [yoreGuestScript, "start"], {
			env: ctx.env,
			detached: true,
			stdio: "ignore",
		});
		t.after(() => killGroup(child.pid));

		// With defer delay = 0.2s and normal interval = 60s, seeing 2 runs within 3s proves deferral retry works.
		await waitFor(
			() => existsSync(aptRuns) && readFileSync(aptRuns, "utf8").trim().split("\n").length >= 2,
			4000,
		);
		assert.equal(readFileSync(aptRuns, "utf8").trim().split("\n").length, 2);
	});
});
