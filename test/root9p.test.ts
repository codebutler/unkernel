// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Tests for opt-in 9P2000.L-over-vsock guest root support (codebutler/pc#2562):
//   1. guest/src/kw9p.c option parsing, cache modes, metatimeout safety, and mount(2) args
//   2. guest/base/initramfs/init cmdline parsing, 9P root mount, seeding, /nix/store, pivot_root, fallback
//   3. Host SDK raw 9P2000.L frame bridge, MessagePort handler, dual exports, cmdline helpers, and pre-boot ordering
//
//   node --test test/root9p.test.ts
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { P9FrameAssembler, P9_PORT, p9PortHandler, serve9p, type P9RawHandler } from "../js/core/9p.ts";
import { MemoryFs } from "../js/core/memfs.ts";
import {
	MountError,
	MountTable,
	applyRoot9pCmdline,
	parseP9Exports,
	root9pCmdlineSuffix,
} from "../js/core/mounts.ts";
import {
	VSOCK_GUEST_CID,
	VSOCK_HOST_CID,
	VSOCK_OP_REQUEST,
	VSOCK_OP_RESPONSE,
	VSOCK_OP_RW,
	VSOCK_TYPE_STREAM,
	VsockHost,
	decodeVsockHeader,
	encodeVsockPacket,
	type Vsock,
	type VsockConnection,
	type VsockListener,
} from "../js/core/vsock.ts";
import { createKernelInWorker } from "../js/core/worker-host.ts";
import type { FromWorker, ToWorker, WorkerEndpoint } from "../js/core/worker-protocol.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const initScript = path.join(repoRoot, "guest/base/initramfs/init");
const kwOverlayScript = path.join(repoRoot, "guest/base/rootfs/usr/sbin/kw-overlay");
const kw9pSource = path.join(repoRoot, "guest/src/kw9p.c");

const enc = new TextEncoder();
const dec = new TextDecoder();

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

// --- Minimal 9P2000.L wire helpers ---------------------------------------------

const P9 = {
	Rlerror: 7,
	Tlopen: 12,
	Tgetattr: 24,
	Rgetattr: 25,
	Txattrwalk: 30,
	Rxattrwalk: 31,
	Tmkdir: 72,
	Tversion: 100,
	Rversion: 101,
	Tattach: 104,
	Rattach: 105,
	Tflush: 108,
	Rflush: 109,
	Twalk: 110,
	Rwalk: 111,
	Tread: 116,
	Rread: 117,
	Twrite: 118,
	Rwrite: 119,
	Tclunk: 120,
	Rclunk: 121,
	Tremove: 122,
} as const;

class Enc {
	parts: number[] = [];
	u8(v: number) { this.parts.push(v & 0xff); return this; }
	u16(v: number) { return this.u8(v).u8(v >> 8); }
	u32(v: number) { return this.u16(v & 0xffff).u16(v >>> 16); }
	u64(v: number) { return this.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32)); }
	str(s: string) { const b = enc.encode(s); this.u16(b.length); for (const x of b) this.u8(x); return this; }
	bytes(b: Uint8Array) { for (const x of b) this.u8(x); return this; }
	frame(type: number, tag: number): Uint8Array {
		const n = this.parts.length + 7;
		return Uint8Array.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24, type, tag & 0xff, tag >> 8, ...this.parts]);
	}
}

class Dec {
	at = 7;
	dv: DataView;
	readonly b: Uint8Array;
	constructor(b: Uint8Array) { this.b = b; this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
	u8() { return this.b[this.at++]!; }
	u16() { const v = this.dv.getUint16(this.at, true); this.at += 2; return v; }
	u32() { const v = this.dv.getUint32(this.at, true); this.at += 4; return v; }
	u64() { const v = this.dv.getBigUint64(this.at, true); this.at += 8; return v; }
	str() { const n = this.u16(); const s = dec.decode(this.b.subarray(this.at, this.at + n)); this.at += n; return s; }
	qid() { return { type: this.u8(), version: this.u32(), path: this.u64() }; }
	bytes(n: number) { const s = this.b.slice(this.at, this.at + n); this.at += n; return s; }
}

class FakeVsock implements Vsock {
	readonly guestCid = VSOCK_GUEST_CID;
	readonly stats = { open: 0, accepted: 0, connected: 0, refused: 0, resets: 0, bytesIn: 0, bytesOut: 0, violations: 0 };
	#listeners = new Map<number, (c: VsockConnection) => void>();
	#nextPort = 10000;

	hasListener(port: number): boolean {
		return this.#listeners.has(port);
	}

	listen(port: number, onConnection?: (c: VsockConnection) => void): VsockListener {
		if (this.#listeners.has(port)) throw new Error(`EADDRINUSE ${port}`);
		if (onConnection) this.#listeners.set(port, onConnection);
		return {
			port,
			accept: async () => null,
			close: () => { this.#listeners.delete(port); },
			async *[Symbol.asyncIterator]() {},
		};
	}

	connect(): Promise<VsockConnection> {
		return Promise.reject(new Error("not used"));
	}

	dial(port = P9_PORT): { toServer: WritableStream<Uint8Array>; fromServer: ReadableStream<Uint8Array>; reset: () => void } {
		const onConn = this.#listeners.get(port);
		if (!onConn) throw new Error(`ECONNREFUSED port ${port}`);
		const toServer = new TransformStream<Uint8Array, Uint8Array>();
		const fromServer = new TransformStream<Uint8Array, Uint8Array>();
		let resolveClosed!: (how: "closed" | "reset") => void;
		let closed = false;
		const finish = (how: "closed" | "reset") => {
			if (closed) return;
			closed = true;
			resolveClosed(how);
		};
		const conn: VsockConnection = {
			localPort: port,
			remotePort: this.#nextPort++,
			readable: toServer.readable,
			writable: fromServer.writable as WritableStream<Uint8Array | string>,
			closed: new Promise((r) => (resolveClosed = r)),
			close: () => {
				finish("closed");
				void fromServer.writable.close().catch(() => {});
			},
			reset: () => {
				finish("reset");
				void fromServer.writable.abort(new Error("reset")).catch(() => {});
				void toServer.readable.cancel().catch(() => {});
			},
		};
		onConn(conn);
		return { toServer: toServer.writable, fromServer: fromServer.readable, reset: () => conn.reset() };
	}
}

class P9TestClient {
	#w: WritableStreamDefaultWriter<Uint8Array>;
	#pending = new Map<number, (d: Dec) => void>();
	#nextTag = 1;
	readonly conn: { toServer: WritableStream<Uint8Array>; fromServer: ReadableStream<Uint8Array>; reset: () => void };

	constructor(conn: { toServer: WritableStream<Uint8Array>; fromServer: ReadableStream<Uint8Array>; reset: () => void }) {
		this.conn = conn;
		this.#w = conn.toServer.getWriter();
		void this.#read();
	}

	async #read() {
		const asm = new P9FrameAssembler(4 * 1024 * 1024);
		const r = this.conn.fromServer.getReader();
		for (;;) {
			const { done, value } = await r.read().catch(() => ({ done: true, value: undefined }));
			if (done) break;
			asm.push(value!);
			for (let f = asm.next(); f; f = asm.next()) {
				const tag = f[5]! | (f[6]! << 8);
				const cb = this.#pending.get(tag);
				if (cb) {
					this.#pending.delete(tag);
					cb(new Dec(f));
				}
			}
		}
	}

	end() {
		void this.#w.close().catch(() => {});
	}

	rpcRaw(type: number, body: Enc = new Enc(), tag = (this.#nextTag++ % 0xfff0) + 1): Promise<Dec> {
		return new Promise((resolve) => {
			this.#pending.set(tag, resolve);
			void this.#w.write(body.frame(type, tag)).catch(() => {});
		});
	}

	async version(msize = 512 * 1024) {
		const d = await this.rpcRaw(P9.Tversion, new Enc().u32(msize).str("9P2000.L"), 0xffff);
		assert.equal(d.b[4], P9.Rversion);
		return { msize: d.u32(), version: d.str() };
	}

	async attach(aname: string, fid = 0, nUname = 0) {
		return this.rpcRaw(P9.Tattach, new Enc().u32(fid).u32(0xffffffff).str("root").str(aname).u32(nUname));
	}
}

// =============================================================================
// 1. guest/src/kw9p.c — option parsing, cache modes & mount(2) verification
// =============================================================================

describe("guest/src/kw9p.c options and cache modes", () => {
	const ccCheck = spawnSync("cc", ["--version"], { encoding: "utf8" });

	function buildKw9pHarness(t: { after(fn: () => unknown): void }): string {
		const dir = makeTempDir(t, "unkernel-kw9p-test-");
		const inc = path.join(dir, "inc");
		mkdirSync(path.join(inc, "linux"), { recursive: true });
		mkdirSync(path.join(inc, "sys"), { recursive: true });

		// Minimal Linux AF_VSOCK & mount(2) stubs so host cc can compile & execute kw9p.c directly.
		writeFileSync(
			path.join(inc, "linux/vm_sockets.h"),
			`#ifndef STUB_VM_SOCKETS_H
#define STUB_VM_SOCKETS_H
#include <sys/socket.h>
#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif
#ifndef SOCK_CLOEXEC
#define SOCK_CLOEXEC 0
#endif
#define VMADDR_CID_HOST 2
struct sockaddr_vm {
	unsigned short svm_family;
	unsigned short svm_reserved1;
	unsigned int svm_port;
	unsigned int svm_cid;
	unsigned char svm_zero[4];
};
#endif
`,
		);
		writeFileSync(
			path.join(inc, "sys/mount.h"),
			`#ifndef STUB_SYS_MOUNT_H
#define STUB_SYS_MOUNT_H
#define MS_RDONLY 1UL
int kw9p_test_mount(const char *source, const char *target, const char *fstype, unsigned long flags, const void *data);
#define mount kw9p_test_mount
#endif
`,
		);

		const harnessC = path.join(dir, "harness.c");
		const bin = path.join(dir, "kw9p-test");
		writeFileSync(
			harnessC,
			`#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

static int fake_fd = 42;
static unsigned int last_cid = 0;
static unsigned int last_port = 0;

int kw9p_test_socket(int domain, int type, int proto) {
	(void)type; (void)proto;
	if (domain != AF_VSOCK) { errno = EAFNOSUPPORT; return -1; }
	return fake_fd;
}

int kw9p_test_connect(int fd, const struct sockaddr *addr, socklen_t len) {
	const struct sockaddr_vm *vm = (const struct sockaddr_vm *)addr;
	(void)len;
	if (fd != fake_fd) { errno = EBADF; return -1; }
	last_cid = vm->svm_cid;
	last_port = vm->svm_port;
	if (getenv("KW9P_FAIL_CONNECT")) {
		errno = ECONNREFUSED;
		return -1;
	}
	return 0;
}

int kw9p_test_close(int fd) {
	(void)fd;
	return 0;
}

int kw9p_test_mount(const char *source, const char *target, const char *fstype, unsigned long flags, const void *data) {
	printf("cid=%u\\nport=%u\\nsource=%s\\ntarget=%s\\nfstype=%s\\nflags=%lu\\ndata=%s\\n",
	       last_cid, last_port, source, target, fstype, flags, (const char *)data);
	return 0;
}

#define socket kw9p_test_socket
#define connect kw9p_test_connect
#define close kw9p_test_close
#include ${JSON.stringify(kw9pSource)}
`,
		);

		const res = spawnSync("cc", ["-Wall", "-Wextra", "-Werror", "-I", inc, "-o", bin, harnessC], {
			encoding: "utf8",
		});
		assert.equal(res.status, 0, `compiling kw9p.c failed:\n${res.stderr}`);
		return bin;
	}

	function parseKv(stdout: string): Record<string, string> {
		const out: Record<string, string> = {};
		for (const line of stdout.trim().split("\n")) {
			const i = line.indexOf("=");
			if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
		}
		return out;
	}

	test("compiles cleanly with -Wall -Wextra -Werror and preserves legacy default + ro mount options", { skip: ccCheck.status !== 0 }, (t) => {
		const bin = buildKw9pHarness(t);
		const mntDir = path.join(makeTempDir(t, "kw9p-mnt-"), "target");

		const r1 = spawnSync(bin, ["fs1", mntDir], { encoding: "utf8" });
		assert.equal(r1.status, 0, r1.stderr);
		const kv1 = parseKv(r1.stdout);
		assert.equal(kv1.cid, "2");
		assert.equal(kv1.port, "564");
		assert.equal(kv1.source, "kw9p:fs1");
		assert.equal(kv1.fstype, "9p");
		assert.equal(kv1.flags, "0");
		assert.equal(
			kv1.data,
			"trans=fd,rfdno=42,wfdno=42,version=9p2000.L,aname=fs1,cache=readahead,metatimeout=1000,noxattr,access=client,msize=131072",
		);

		const r2 = spawnSync(bin, ["fs1", mntDir, "ro"], { encoding: "utf8" });
		assert.equal(r2.status, 0, r2.stderr);
		const kv2 = parseKv(r2.stdout);
		assert.equal(kv2.flags, "1");
		assert.equal(kv2.data, kv1.data);
	});

	test("supports cache=none, cache=loose, xattr, posixacl, msize, port, access, and rootflags compatibility", { skip: ccCheck.status !== 0 }, (t) => {
		const bin = buildKw9pHarness(t);
		const mntDir = path.join(makeTempDir(t, "kw9p-mnt-"), "root");

		// Coherent 9P root (pc linuxroot): cache=none + xattr + msize=524288 -> no metatimeout, no noxattr.
		const rNone = spawnSync(
			bin,
			["linuxroot", mntDir, "-o", "cache=none,xattr,rw,trans=vsock,version=9p2000.L,msize=524288,cache=none"],
			{ encoding: "utf8" },
		);
		assert.equal(rNone.status, 0, rNone.stderr);
		const kvNone = parseKv(rNone.stdout);
		assert.equal(kvNone.flags, "0");
		assert.equal(
			kvNone.data,
			"trans=fd,rfdno=42,wfdno=42,version=9p2000.L,aname=linuxroot,cache=none,access=client,msize=524288",
		);

		// Loose read-only /nix/store mount: cache=loose + ro -> no metatimeout (avoids v9fs EINVAL).
		const rLoose = spawnSync(
			bin,
			["nixstore", mntDir, "-o", "cache=loose,ro,xattr,msize=524288"],
			{ encoding: "utf8" },
		);
		assert.equal(rLoose.status, 0, rLoose.stderr);
		const kvLoose = parseKv(rLoose.stdout);
		assert.equal(kvLoose.flags, "1");
		assert.equal(
			kvLoose.data,
			"trans=fd,rfdno=42,wfdno=42,version=9p2000.L,aname=nixstore,cache=loose,access=client,msize=524288",
		);

		// Explicit metatimeout=0 with cache=readahead omits metatimeout; posixacl implies xattr; custom port & access.
		const rAcl = spawnSync(
			bin,
			["myroot", mntDir, "-o", "cache=readahead,metatimeout=250,posixacl,access=any,port=1564"],
			{ encoding: "utf8" },
		);
		assert.equal(rAcl.status, 0, rAcl.stderr);
		const kvAcl = parseKv(rAcl.stdout);
		assert.equal(kvAcl.port, "1564");
		assert.equal(
			kvAcl.data,
			"trans=fd,rfdno=42,wfdno=42,version=9p2000.L,aname=myroot,cache=readahead,metatimeout=250,posixacl,access=any,msize=131072",
		);
	});

	test("rejects conflicting or invalid options with exit 2 and reports connect failure with exit 1", { skip: ccCheck.status !== 0 }, (t) => {
		const bin = buildKw9pHarness(t);
		const mntDir = path.join(makeTempDir(t, "kw9p-mnt-"), "bad");

		const badCases: string[][] = [
			["linuxroot", mntDir, "-o", "cache=loose,metatimeout=1000"],
			["linuxroot", mntDir, "-o", "cache=none,metatimeout=500"],
			["linuxroot", mntDir, "-o", "posixacl,noxattr"],
			["linuxroot", mntDir, "-o", "noxattr,posixacl"],
			["linuxroot", mntDir, "-o", "cache=bogus"],
			["linuxroot", mntDir, "-o", "msize=1024"],
			["linuxroot", mntDir, "-o", "trans=virtio"],
			["linuxroot", mntDir, "-o", "version=9p2000"],
			["linuxroot", mntDir, "-o", "unknown=1"],
			["bad,name", mntDir],
			["linuxroot", "relative/path"],
		];
		for (const args of badCases) {
			const res = spawnSync(bin, args, { encoding: "utf8" });
			assert.equal(res.status, 2, `expected exit 2 for ${args.join(" ")}, got ${res.status} (${res.stderr})`);
		}

		const failConn = spawnSync(bin, ["linuxroot", mntDir, "-o", "cache=none"], {
			encoding: "utf8",
			env: { ...process.env, KW9P_FAIL_CONNECT: "1" },
		});
		assert.equal(failConn.status, 1);
		assert.match(failConn.stderr, /kw9p: connect to the host's 9p server:.*\(errno \d+\)/);
	});
});

// =============================================================================
// 2. guest/base/initramfs/init — 9P root mount, seeding, /nix/store, pivot_root
// =============================================================================

describe("guest/base/initramfs/init 9P root and backward compatibility", () => {
	test("init and kw-overlay pass dash -n, sh -n, and stage.sh strip_header", () => {
		for (const script of [initScript, kwOverlayScript]) {
			const sh = spawnSync("sh", ["-n", script], { encoding: "utf8" });
			assert.equal(sh.status, 0, `sh -n ${script}: ${sh.stderr}`);
			const dash = spawnSync("dash", ["-n", script], { encoding: "utf8" });
			if (!dash.error) assert.equal(dash.status, 0, `dash -n ${script}: ${dash.stderr}`);
		}
		const stripAwk = `
			NR == 1 && /^#!/ { print; next }
			state == 0 && /^(#|\\/\\/)( |$)/ { hdr = 1; next }
			state == 0 && hdr && /^$/ { state = 1; next }
			state == 0 { exit 1 }
			{ print }
			END { if (!state) exit 1 }
		`;
		for (const file of [initScript, kwOverlayScript]) {
			const res = spawnSync("awk", [stripAwk, file], { encoding: "utf8" });
			assert.equal(res.status, 0, `${file} failed strip_header`);
			assert.doesNotMatch(res.stdout, /SPDX-License-Identifier/);
		}
	});

	interface InitSimOpts {
		cmdline: string;
		kw9pFail?: string;
		kw9pSeedFiles?: Record<string, string>;
		hasKwroot?: boolean;
		kwrootFiles?: Record<string, string>;
		layerFiles?: Record<string, string>;
		preExistingHome?: Record<string, string>;
		nixstoreFail?: string;
	}

	function runInitSim(t: { after(fn: () => unknown): void }, opts: InitSimOpts) {
		const dir = makeTempDir(t, "unkernel-init-sim-");
		const root = path.join(dir, "root");
		const bin = path.join(dir, "bin");
		const logFile = path.join(dir, "calls.log");
		const mountedFile = path.join(dir, "mounted.list");
		for (const d of ["dev", "proc", "sys/class/block", "run", "tmp", "data", "mnt", "kw/distro", "kw/layer", "kw/tmp"]) {
			mkdirSync(path.join(root, d), { recursive: true });
		}
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(root, "proc/cmdline"), opts.cmdline + "\n");
		writeFileSync(logFile, "");
		writeFileSync(mountedFile, "");

		// Populate /kw/layer.
		for (const [rel, content] of Object.entries(opts.layerFiles ?? {
			"usr/bin/kwbox": "#!/bin/sh\necho kwbox\n",
			"usr/lib/kw/rc": "#!/bin/sh\nexit 0\n",
		})) {
			const p = path.join(root, "kw/layer", rel);
			mkdirSync(path.dirname(p), { recursive: true });
			writeFileSync(p, content);
			if (content.startsWith("#!")) chmodSync(p, 0o755);
		}

		// Optionally create a fake kwroot disk image with EROFS label "kwroot" at offset 136*8 = 1088.
		const distroStage = path.join(dir, "distro-stage");
		if (opts.hasKwroot) {
			mkdirSync(path.join(root, "sys/class/block/wda"), { recursive: true });
			const buf = Buffer.alloc(2048);
			buf.write("kwroot", 136 * 8, "ascii");
			writeFileSync(path.join(root, "dev/wda"), buf);
			mkdirSync(distroStage, { recursive: true });
			for (const [rel, content] of Object.entries(opts.kwrootFiles ?? {
				"bin/sh": "#!/bin/sh\nexit 0\n",
				"usr/local/sbin/kw-init": `#!/bin/sh\necho "EXEC:kw-init" >> ${JSON.stringify(logFile)}\nexit 0\n`,
				"usr/lib/kw-distro": "debian\n",
				"usr/lib/kw-image": "debian-test-1\n",
			})) {
				const p = path.join(distroStage, rel);
				mkdirSync(path.dirname(p), { recursive: true });
				writeFileSync(p, content);
				if (content.startsWith("#!")) chmodSync(p, 0o755);
			}
		}

		// Pre-populated files to materialize when kwbox 9p mounts root.
		const p9Stage = path.join(dir, "p9-stage");
		mkdirSync(p9Stage, { recursive: true });
		for (const [rel, content] of Object.entries(opts.kw9pSeedFiles ?? {})) {
			const p = path.join(p9Stage, rel);
			mkdirSync(path.dirname(p), { recursive: true });
			writeFileSync(p, content);
			if (content.startsWith("#!")) chmodSync(p, 0o755);
		}
		for (const [rel, content] of Object.entries(opts.preExistingHome ?? {})) {
			const p = path.join(p9Stage, "home", rel);
			mkdirSync(path.dirname(p), { recursive: true });
			writeFileSync(p, content);
		}

		// Fake commands in $bin (fallback to system /bin:/usr/bin for cp, mkdir, cat, ls, dd, tr, grep, etc.).
		writeExecutable(
			path.join(bin, "mount"),
			`#!/bin/sh
echo "mount $*" >> ${JSON.stringify(logFile)}
# Track last arg as mounted point unless -o remount
last=
for x in "$@"; do last=$x; done
case " $* " in
*" -t erofs "*)
	cp -a ${JSON.stringify(distroStage)}/. "$last/"
	;;
*" -t overlay "*)
	cp -a ${JSON.stringify(path.join(root, "kw/distro"))}/. "$last/" 2>/dev/null || true
	cp -a ${JSON.stringify(path.join(root, "kw/layer"))}/. "$last/" 2>/dev/null || true
	;;
esac
case " $* " in
*" remount,"*) ;;
*) echo "$last" >> ${JSON.stringify(mountedFile)} ;;
esac
exit 0
`,
		);
		writeExecutable(
			path.join(bin, "umount"),
			`#!/bin/sh
echo "umount $*" >> ${JSON.stringify(logFile)}
exit 0
`,
		);
		writeExecutable(
			path.join(bin, "mountpoint"),
			`#!/bin/sh
[ "$1" = "-q" ] && shift
grep -Fxq "$1" ${JSON.stringify(mountedFile)} 2>/dev/null
`,
		);
		writeExecutable(
			path.join(bin, "pivot_root"),
			`#!/bin/sh
echo "pivot_root cwd=$(pwd) args=$*" >> ${JSON.stringify(logFile)}
exit 0
`,
		);
		writeExecutable(
			path.join(bin, "chroot"),
			`#!/bin/sh
newroot=$1; shift
# Simulate chroot check against files under $newroot.
if [ "$1" = "/bin/sh" ] && [ "$2" = "-c" ]; then
	[ -x "$newroot/bin/sh" ] || exit 1
	case $3 in
	:) exit 0 ;;
	*)
		init_arg=$5
		([ -n "$init_arg" ] && [ -x "$newroot$init_arg" ]) || [ -x "$newroot/usr/local/sbin/kw-init" ] || [ -x "$newroot/sbin/init" ]
		exit $?
		;;
	esac
fi
exit 0
`,
		);
		writeExecutable(
			path.join(bin, "kwbox"),
			`#!/bin/sh
echo "kwbox $*" >> ${JSON.stringify(logFile)}
if [ "$1" = "9p" ]; then
	name=$2 target=$3
	if [ "$target" = ${JSON.stringify(path.join(root, "mnt"))} ]; then
		if [ -n ${JSON.stringify(opts.kw9pFail ?? "")} ]; then
			echo ${JSON.stringify(opts.kw9pFail ?? "")} >&2
			exit 1
		fi
		mkdir -p "$target"
		cp -a ${JSON.stringify(p9Stage)}/. "$target/" 2>/dev/null || true
		echo "$target" >> ${JSON.stringify(mountedFile)}
		exit 0
	fi
	if [ "$target" = ${JSON.stringify(path.join(root, "mnt/nix/store"))} ]; then
		if [ -n ${JSON.stringify(opts.nixstoreFail ?? "")} ]; then
			echo ${JSON.stringify(opts.nixstoreFail ?? "")} >&2
			exit 1
		fi
		mkdir -p "$target"
		echo "$target" >> ${JSON.stringify(mountedFile)}
		exit 0
	fi
fi
exit 0
`,
		);
		writeExecutable(
			path.join(bin, "busybox"),
			`#!/bin/sh
echo "EXEC:busybox $*" >> ${JSON.stringify(logFile)}
exit 0
`,
		);

		const res = spawnSync("dash", [initScript], {
			encoding: "utf8",
			env: {
				...process.env,
				KW_INIT_ROOT: root,
				KW_INIT_PATH: `${bin}:/usr/bin:/bin`,
				KW_INIT_KWBOX: path.join(bin, "kwbox"),
				KW_INIT_BUSYBOX: path.join(bin, "busybox"),
				KW_INIT_EXEC_PATH: `${bin}:/usr/bin:/bin`,
			},
		});
		const calls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
		const kwBase = existsSync(path.join(root, "run/kw-base"))
			? readFileSync(path.join(root, "run/kw-base"), "utf8")
			: "";
		const overlayMsg = existsSync(path.join(root, "run/kw-overlay.msg"))
			? readFileSync(path.join(root, "run/kw-overlay.msg"), "utf8")
			: "";
		return { res, root, calls, kwBase, overlayMsg };
	}

	test("default EROFS + overlay boot is untouched when no 9P root cmdline flag is set", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init",
			hasKwroot: true,
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(!sim.calls.some((c) => c.startsWith("kwbox 9p")), "kwbox 9p must not run on default EROFS boot");
		assert.ok(sim.calls.some((c) => c.includes("-t overlay")), "overlay mount must run");
		assert.ok(sim.calls.some((c) => c.includes("pivot_root") && c.endsWith("args=. run/kw-lower")));
		assert.ok(sim.calls.includes("EXEC:kw-init"));
		assert.match(sim.kwBase, /^upper=tmpfs$/m);
	});

	test("kw.root9p mounts pre-seeded 9P root directly without any disk image and pivots cleanly", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot kw.root9p.cache=none kw.root9p.msize=524288",
			hasKwroot: false,
			kw9pSeedFiles: {
				"bin/sh": "#!/bin/sh\nexit 0\n",
				"usr/local/sbin/kw-init": "#!/bin/sh\nexit 0\n",
				"usr/lib/kw-distro": "debian\n",
				"usr/lib/kw-image": "yore-9p-1\n",
			},
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		const mountCall = sim.calls.find((c) => c.startsWith("kwbox 9p linuxroot "));
		assert.ok(mountCall, `expected kwbox 9p linuxroot call, got:\n${sim.calls.join("\n")}`);
		assert.match(mountCall, /-o cache=none,xattr,cache=none,msize=524288$/);
		assert.ok(sim.calls.some((c) => c.includes("pivot_root") && c.endsWith("args=. run/kw-lower")));
		assert.match(sim.kwBase, /^name=debian$/m);
		assert.match(sim.kwBase, /^upper=9p$/m);
		assert.match(sim.kwBase, /^dev=kw9p:linuxroot$/m);
		assert.match(sim.kwBase, /^fstype=9p$/m);
	});

	test("pc rootfstype=9p cmdline mounts linuxroot and /nix/store before pivot_root and honors init=", (t) => {
		const sim = runInitSim(t, {
			cmdline: [
				"console=hvc0 rdinit=/init kw.wayland=1",
				"root=linuxroot rootfstype=9p",
				"rootflags=trans=vsock,version=9p2000.L,msize=524288,cache=none rw",
				"yore.root=9p yore.switch_root=1 yore.arch=aarch64-linux",
				"yore.nixstore=nixstore yore.nixstore_aname=/nix/store/aarch64-linux",
				"yore.nixstore_flags=trans=vsock,version=9p2000.L,msize=524288,cache=loose,ro",
				"init=/sbin/custom-init",
			].join(" "),
			hasKwroot: false,
			kw9pSeedFiles: {
				"bin/sh": "#!/bin/sh\nexit 0\n",
				"sbin/custom-init": "#!/bin/sh\nexit 0\n",
			},
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		const rootIdx = sim.calls.findIndex((c) => c.startsWith("kwbox 9p linuxroot "));
		const nixIdx = sim.calls.findIndex((c) => c.startsWith("kwbox 9p nixstore "));
		const pivotIdx = sim.calls.findIndex((c) => c.startsWith("pivot_root "));
		assert.ok(rootIdx >= 0, "linuxroot must mount");
		assert.ok(nixIdx > rootIdx, "nixstore must mount after linuxroot");
		assert.ok(pivotIdx > nixIdx, "pivot_root must happen after nixstore mount");
		assert.match(sim.calls[nixIdx]!, /cache=loose,ro,xattr,trans=vsock,version=9p2000\.L,msize=524288,cache=loose,ro/);
	});

	test("seeds an empty 9P root from attached kwroot + /kw/layer while preserving existing /home", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot",
			hasKwroot: true,
			kwrootFiles: {
				"bin/sh": "#!/bin/sh\nexit 0\n",
				"usr/local/sbin/kw-init": "#!/bin/sh\nexit 0\n",
				"usr/lib/kw-distro": "debian\n",
				"usr/lib/kw-image": "debian-seed-1\n",
				"home/user/README": "default readme\n",
				"etc/from-distro": "distro\n",
			},
			layerFiles: {
				"usr/bin/kwbox": "#!/bin/sh\necho kwbox\n",
				"etc/from-layer": "layer\n",
			},
			preExistingHome: {
				"alice/notes.txt": "keep me!\n",
			},
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.equal(readFileSync(path.join(sim.root, "mnt/etc/from-distro"), "utf8"), "distro\n");
		assert.equal(readFileSync(path.join(sim.root, "mnt/etc/from-layer"), "utf8"), "layer\n");
		assert.equal(readFileSync(path.join(sim.root, "mnt/home/alice/notes.txt"), "utf8"), "keep me!\n");
		assert.ok(!existsSync(path.join(sim.root, "mnt/home/user/README")), "existing non-empty /home must not be clobbered");
		assert.match(sim.overlayMsg, /kw-root9p: seeded debian into 9p root 'linuxroot'/);
	});

	test("kw.root9p.seed=never skips seeding and reports a clear fallback error on empty 9P root", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot kw.root9p.seed=never",
			hasKwroot: true,
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(sim.calls.includes("EXEC:busybox init"));
		assert.match(sim.kwBase, /^upper=none$/m);
		assert.match(sim.kwBase, /^why=the 9p root 'linuxroot' cannot boot: \/bin\/sh is missing$/m);
	});

	test("reports clear error and falls back to base shell when host 9P root server is unavailable", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot",
			kw9pFail: "kw9p: connect to the host's 9p server: Connection refused (errno 111)",
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(sim.calls.includes("EXEC:busybox init"));
		assert.match(sim.kwBase, /^upper=none$/m);
		assert.match(sim.kwBase, /cannot mount 9p root 'linuxroot'.*Connection refused/);
		assert.match(sim.overlayMsg, /kw-root9p: failed to mount 9p root 'linuxroot'/);
	});

	test("kw.root=base escape hatch takes precedence over kw.root9p", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root=base kw.root9p=linuxroot",
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(!sim.calls.some((c) => c.startsWith("kwbox 9p")));
		assert.ok(sim.calls.includes("EXEC:busybox init"));
		assert.match(sim.kwBase, /^why=kw\.root=base on the kernel command line$/m);
	});

	test("nixstore mount failure unmounts root cleanly and drops to base shell with diagnostic", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init root=linuxroot rootfstype=9p yore.root=9p yore.nixstore=nixstore",
			kw9pSeedFiles: {
				"bin/sh": "#!/bin/sh\nexit 0\n",
				"sbin/init": "#!/bin/sh\nexit 0\n",
			},
			nixstoreFail: "kw9p: mount nixstore: No such file or directory (errno 2)",
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(sim.calls.includes("EXEC:busybox init"));
		assert.ok(sim.calls.some((c) => c.startsWith("umount ") && c.endsWith("/mnt")));
		assert.match(sim.kwBase, /^upper=none$/m);
		assert.match(sim.kwBase, /cannot mount 9p nixstore 'nixstore'/);
	});

	test("read-only empty 9P root skips seeding and logs a clear notice", (t) => {
		const sim = runInitSim(t, {
			cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot ro",
			hasKwroot: true,
		});
		assert.equal(sim.res.status, 0, sim.res.stderr);
		assert.ok(sim.calls.includes("EXEC:busybox init"));
		assert.match(sim.overlayMsg, /mounted read-only; skipping seed/);
		assert.match(sim.kwBase, /^upper=none$/m);
	});
});

// =============================================================================
// 3. Host SDK: raw 9P2000.L bridge, MessagePort handler, cmdline & pre-boot ordering
// =============================================================================

describe("Host SDK raw 9P2000.L root transport and pre-boot ordering", () => {
	test("serve9p.addRaw forwards raw 9P2000.L frames with 512 KiB msize, aname rewrite, readOnly, and reconnect", async () => {
		const vsock = new FakeVsock();
		const server = serve9p(vsock);
		const seen: Array<{ type: number; tag: number; aname?: string; raw: Uint8Array }> = [];
		let closed = false;

		const rawHandler: P9RawHandler = {
			attachAname: "",
			maxMsize: 512 * 1024,
			handle(frame) {
				const d = new Dec(frame);
				const type = frame[4]!;
				const tag = frame[5]! | (frame[6]! << 8);
				if (type === P9.Tversion) {
					const msize = d.u32();
					const ver = d.str();
					seen.push({ type, tag, raw: frame.slice() });
					return new Enc().u32(msize).str(ver).frame(P9.Rversion, tag);
				}
				if (type === P9.Tattach) {
					d.u32();
					d.u32();
					d.str();
					const aname = d.str();
					seen.push({ type, tag, aname, raw: frame.slice() });
					return new Enc().u8(0x80).u32(1).u64(1).frame(P9.Rattach, tag);
				}
				seen.push({ type, tag, raw: frame.slice() });
				if (type === P9.Txattrwalk) {
					return new Enc().u64(42).frame(P9.Rxattrwalk, tag);
				}
				return new Enc().u32(1).frame(P9.Rwrite, tag);
			},
			close() {
				closed = true;
			},
		};

		const exp = server.addRaw("linuxroot", rawHandler);
		const client = new P9TestClient(vsock.dial());

		// 1. Tversion negotiates up to 512 KiB (not capped at 128 KiB!).
		const ver = await client.version(512 * 1024);
		assert.deepEqual(ver, { msize: 512 * 1024, version: "9P2000.L" });

		// 2. Tattach routes by "linuxroot", synthesizes Tversion first, rewrites aname -> "".
		const att = await client.attach("linuxroot", 0, 1000);
		assert.equal(att.b[4], P9.Rattach);
		assert.equal(seen[0]?.type, P9.Tversion);
		assert.equal(seen[1]?.type, P9.Tattach);
		assert.equal(seen[1]?.aname, "");
		// Verify n_uname=1000 was preserved verbatim in rewritten Tattach.
		const attDec = new Dec(seen[1]!.raw);
		assert.equal(attDec.u32(), 0); // fid
		assert.equal(attDec.u32(), 0xffffffff); // afid
		assert.equal(attDec.str(), "root");
		assert.equal(attDec.str(), "");
		assert.equal(attDec.u32(), 1000);

		// 3. Raw xattr frame passes straight through untouched (not rejected by Fs server!).
		const xw = await client.rpcRaw(P9.Txattrwalk, new Enc().u32(0).u32(1).str("user.test"));
		assert.equal(xw.b[4], P9.Rxattrwalk);
		assert.equal(xw.u64(), 42n);

		// 4. Second Tattach on same connection with different export name gets ENOENT.
		const badAtt = await client.attach("other", 2);
		assert.equal(badAtt.b[4], P9.Rlerror);
		assert.equal(badAtt.u32(), 2); // ENOENT

		// 5. Concurrent second connection to same raw export gets EBUSY.
		const client2 = new P9TestClient(vsock.dial());
		await client2.version();
		const busyAtt = await client2.attach("linuxroot");
		assert.equal(busyAtt.b[4], P9.Rlerror);
		assert.equal(busyAtt.u32(), 16); // EBUSY
		client2.end();

		// 6. After first connection closes, a named raw export can be re-attached.
		client.end();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(exp.connected, false);
		const client3 = new P9TestClient(vsock.dial());
		await client3.version();
		const reAtt = await client3.attach("linuxroot");
		assert.equal(reAtt.b[4], P9.Rattach);
		client3.end();

		// 7. Read-only raw export rejects mutating frames with EROFS before touching handler.
		let roMutated = false;
		server.addRaw("nixstore", {
			attachAname: "",
			handle(frame) {
				const type = frame[4]!;
				const tag = frame[5]! | (frame[6]! << 8);
				if (type === P9.Tversion) return new Enc().u32(512 * 1024).str("9P2000.L").frame(P9.Rversion, tag);
				if (type === P9.Tattach) return new Enc().u8(0x80).u32(1).u64(2).frame(P9.Rattach, tag);
				roMutated = true;
				return new Enc().frame(type + 1, tag);
			},
		}, { readOnly: true });
		const roClient = new P9TestClient(vsock.dial());
		await roClient.version();
		assert.equal((await roClient.attach("nixstore")).b[4], P9.Rattach);
		const mkdirErr = await roClient.rpcRaw(P9.Tmkdir, new Enc().u32(0).str("foo").u32(0o755).u32(0));
		assert.equal(mkdirErr.b[4], P9.Rlerror);
		assert.equal(mkdirErr.u32(), 30); // EROFS
		assert.equal(roMutated, false);
		roClient.end();

		server.close();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(closed, true);
	});

	test("p9PortHandler bridges MessagePort frame RPCs (pc protocol) alongside Fs mounts on port 564", async () => {
		const vsock = new FakeVsock();
		const server = serve9p(vsock);

		const chRoot = new MessageChannel();
		const chNix = new MessageChannel();

		const attachPortServer = (port: MessagePort, rootIno: number, prefix: string) => {
			const frames: number[] = [];
			port.onmessage = (ev: MessageEvent) => {
				const msg = ev.data as { id: number; op: string; data?: ArrayBuffer };
				if (msg.op === "close") return;
				if (msg.op === "frame" && msg.data) {
					const req = new Uint8Array(msg.data);
					const type = req[4]!;
					const tag = req[5]! | (req[6]! << 8);
					frames.push(type);
					let reply: Uint8Array;
					if (type === P9.Tversion) {
						reply = new Enc().u32(512 * 1024).str("9P2000.L").frame(P9.Rversion, tag);
					} else if (type === P9.Tattach) {
						reply = new Enc().u8(0x80).u32(1).u64(rootIno).frame(P9.Rattach, tag);
					} else if (type === P9.Tread) {
						const payload = enc.encode(`from:${prefix}`);
						reply = new Enc().u32(payload.length).bytes(payload).frame(P9.Rread, tag);
					} else {
						reply = new Enc().u32(38).frame(P9.Rlerror, tag); // ENOSYS
					}
					const ab = reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength);
					port.postMessage({ id: msg.id, op: "frame", ok: true, data: ab }, [ab]);
				}
			};
			return frames;
		};

		const rootFrames = attachPortServer(chRoot.port2, 100, "linuxroot");
		const nixFrames = attachPortServer(chNix.port2, 200, "nixstore");

		server.addRaw("linuxroot", p9PortHandler(chRoot.port1, { closePort: true }));
		server.addRaw("nixstore", p9PortHandler(chNix.port1, { closePort: true }), { readOnly: true });
		const fsExp = server.add(new MemoryFs({ "hello.txt": "world" }));

		// Connect to all three exports on the same vsock port 564!
		const cRoot = new P9TestClient(vsock.dial());
		await cRoot.version(512 * 1024);
		const aRoot = await cRoot.attach("linuxroot");
		assert.equal(aRoot.b[4], P9.Rattach);
		assert.equal(aRoot.qid().path, 100n);
		const rRoot = await cRoot.rpcRaw(P9.Tread, new Enc().u32(0).u64(0).u32(64));
		assert.equal(dec.decode(rRoot.bytes(rRoot.u32())), "from:linuxroot");

		const cNix = new P9TestClient(vsock.dial());
		await cNix.version(512 * 1024);
		const aNix = await cNix.attach("nixstore");
		assert.equal(aNix.b[4], P9.Rattach);
		assert.equal(aNix.qid().path, 200n);
		const rNix = await cNix.rpcRaw(P9.Tread, new Enc().u32(0).u64(0).u32(64));
		assert.equal(dec.decode(rNix.bytes(rNix.u32())), "from:nixstore");

		const cFs = new P9TestClient(vsock.dial());
		await cFs.version(128 * 1024);
		const aFs = await cFs.attach(fsExp.name);
		assert.equal(aFs.b[4], P9.Rattach);
		const wFs = await cFs.rpcRaw(P9.Twalk, new Enc().u32(0).u32(1).u16(1).str("hello.txt"));
		assert.equal(wFs.b[4], P9.Rwalk);

		assert.deepEqual(rootFrames, [P9.Tversion, P9.Tattach, P9.Tread]);
		assert.deepEqual(nixFrames, [P9.Tversion, P9.Tattach, P9.Tread]);

		cRoot.end();
		cNix.end();
		cFs.end();
		server.close();
		chRoot.port2.close();
		chNix.port2.close();
	});

	test("raw session enforces Tflush cancellation, request timeout, malformed reply EIO, and stats", async () => {
		const vsock = new FakeVsock();
		const logs: string[] = [];
		const server = serve9p(vsock, (m) => logs.push(m));
		let releaseSlow!: () => void;

		const exp = server.addRaw("linuxroot", {
			attachAname: "",
			async handle(frame) {
				const type = frame[4]!;
				const tag = frame[5]! | (frame[6]! << 8);
				if (type === P9.Tversion) return new Enc().u32(512 * 1024).str("9P2000.L").frame(P9.Rversion, tag);
				if (type === P9.Tattach) return new Enc().u8(0x80).u32(1).u64(1).frame(P9.Rattach, tag);
				if (type === P9.Twrite) {
					const payloadLen = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(7 + 12, true);
					return new Enc().u32(payloadLen).frame(P9.Rwrite, tag);
				}
				if (type === P9.Tread) {
					// Slow request: either flushed or timed out depending on tag.
					await new Promise<void>((r) => (releaseSlow = r));
					return new Enc().u32(2).bytes(enc.encode("ok")).frame(P9.Rread, tag);
				}
				if (type === P9.Tgetattr) {
					// Malformed short frame (< 7 bytes) -> EIO.
					return new Uint8Array(3);
				}
				return new Enc().u32(38).frame(P9.Rlerror, tag);
			},
		}, { timeout: 60 });

		const c = new P9TestClient(vsock.dial());
		await c.version(512 * 1024);
		assert.equal((await c.attach("linuxroot")).b[4], P9.Rattach);

		// Stats: Twrite records bytesWritten.
		const wr = await c.rpcRaw(P9.Twrite, new Enc().u32(0).u64(0).u32(5).bytes(enc.encode("hello")));
		assert.equal(wr.b[4], P9.Rwrite);
		assert.equal(wr.u32(), 5);
		assert.equal(exp.stats.bytesWritten, 5);

		// Malformed reply -> EIO (errno 5).
		const bad = await c.rpcRaw(P9.Tgetattr, new Enc().u32(0).u64(0x7ff));
		assert.equal(bad.b[4], P9.Rlerror);
		assert.equal(bad.u32(), 5);

		// Tflush cancels in-flight raw request immediately.
		const slowTag = 77;
		void c.rpcRaw(P9.Tread, new Enc().u32(0).u64(0).u32(8), slowTag);
		await new Promise((r) => setTimeout(r, 10));
		const fl = await c.rpcRaw(P9.Tflush, new Enc().u16(slowTag), 78);
		assert.equal(fl.b[4], P9.Rflush);
		releaseSlow();

		// Timeout -> ETIMEDOUT (errno 110).
		const timed = await c.rpcRaw(P9.Tread, new Enc().u32(0).u64(0).u32(8), 79);
		assert.equal(timed.b[4], P9.Rlerror);
		assert.equal(timed.u32(), 110);
		releaseSlow();

		c.end();
		server.close();
		assert.ok(logs.some((l) => l.includes("ETIMEDOUT")));
	});

	test("parseP9Exports, root9pCmdlineSuffix, and applyRoot9pCmdline validate and format options cleanly", () => {
		const ch = new MessageChannel();
		try {
			const parsed = parseP9Exports(
				{
					aname: "linuxroot",
					source: ch.port1,
					cache: "none",
					maxMsize: 512 * 1024,
					seed: "auto",
					exports: {
						nixstore: { source: new MemoryFs({ "drv": "ok" }), readOnly: true },
					},
				},
				{ extra: { "a.txt": "hi" } },
				true,
			);
			assert.equal(parsed.length, 3);
			assert.equal(parsed[0]!.name, "linuxroot");
			assert.equal(parsed[0]!.kind, "raw");
			assert.equal(parsed[1]!.name, "nixstore");
			assert.equal(parsed[1]!.kind, "fs");
			assert.equal(parsed[1]!.readOnly, true);
			assert.equal(parsed[2]!.name, "extra");
			assert.equal(parsed[2]!.kind, "fs");
		} finally {
			ch.port1.close();
			ch.port2.close();
		}

		// Duplicate export names rejected.
		assert.throws(
			() => parseP9Exports({ aname: "linuxroot", source: new MemoryFs() }, { linuxroot: new MemoryFs() }, true),
			(e: unknown) => e instanceof MountError && e.code === "EINVAL",
		);
		// vsock: false rejected with ENODEV.
		assert.throws(
			() => parseP9Exports({ source: new MemoryFs() }, undefined, false),
			(e: unknown) => e instanceof MountError && e.code === "ENODEV",
		);

		const suffix = root9pCmdlineSuffix({
			source: new MemoryFs(),
			aname: "linuxroot",
			cache: "loose",
			maxMsize: 512 * 1024,
			seed: "never",
			readOnly: true,
		});
		assert.equal(suffix, "kw.root9p=linuxroot kw.root9p.cache=loose kw.root9p.msize=524288 kw.root9p.seed=never ro");
		assert.equal(
			applyRoot9pCmdline("console=hvc0 rdinit=/init", suffix),
			"console=hvc0 rdinit=/init kw.root9p=linuxroot kw.root9p.cache=loose kw.root9p.msize=524288 kw.root9p.seed=never ro",
		);
		// Does not duplicate if caller already passed rootfstype=9p or kw.root9p=.
		const pcCmd = "console=hvc0 rdinit=/init root=linuxroot rootfstype=9p yore.root=9p";
		assert.equal(applyRoot9pCmdline(pcCmd, suffix), pcCmd);
		assert.equal(root9pCmdlineSuffix({ source: new MemoryFs(), appendCmdline: false }), "");
	});

	test("early-boot vsock listener on port 564 accepts the very first guest packet before kwtty or boot completes", async () => {
		const toGuest: Uint8Array[] = [];
		const vsockHost = new VsockHost({ send: (pkt) => toGuest.push(pkt) });
		vsockHost.deviceReady(VSOCK_GUEST_CID, 65536);

		const table = new MountTable(vsockHost, () => {});
		const parsed = parseP9Exports(
			{
				aname: "linuxroot",
				source: {
					attachAname: "",
					handle(frame) {
						const type = frame[4]!;
						const tag = frame[5]! | (frame[6]! << 8);
						if (type === P9.Tversion) return new Enc().u32(512 * 1024).str("9P2000.L").frame(P9.Rversion, tag);
						if (type === P9.Tattach) return new Enc().u8(0x80).u32(7).u64(777).frame(P9.Rattach, tag);
						return new Enc().u32(38).frame(P9.Rlerror, tag);
					},
				},
			},
			undefined,
			true,
		);
		table.serveExports(parsed);
		assert.ok(table.snapshotBlocker(true), "snapshots must be blocked while a pre-boot 9P export is active");

		// Simulate guest /init immediately sending VSOCK_OP_REQUEST to port 564.
		vsockHost.receive(
			encodeVsockPacket({
				srcCid: VSOCK_GUEST_CID,
				dstCid: VSOCK_HOST_CID,
				srcPort: 20001,
				dstPort: P9_PORT,
				type: VSOCK_TYPE_STREAM,
				op: VSOCK_OP_REQUEST,
				flags: 0,
				bufAlloc: 262144,
				fwdCnt: 0,
			}),
		);
		// Immediate VSOCK_OP_RESPONSE (not RST!) on the very first attempt!
		assert.equal(toGuest.length, 1);
		assert.equal(decodeVsockHeader(toGuest[0]!).op, VSOCK_OP_RESPONSE);

		// Send Tversion + Tattach over vsock RW packets.
		const tver = new Enc().u32(512 * 1024).str("9P2000.L").frame(P9.Tversion, 0xffff);
		vsockHost.receive(
			encodeVsockPacket(
				{
					srcCid: VSOCK_GUEST_CID,
					dstCid: VSOCK_HOST_CID,
					srcPort: 20001,
					dstPort: P9_PORT,
					type: VSOCK_TYPE_STREAM,
					op: VSOCK_OP_RW,
					flags: 0,
					bufAlloc: 262144,
					fwdCnt: 0,
				},
				tver,
			),
		);
		await new Promise((r) => setTimeout(r, 20));
		const rwReplies = toGuest
			.map((p) => ({ h: decodeVsockHeader(p), body: p.subarray(44) }))
			.filter((x) => x.h.op === VSOCK_OP_RW);
		assert.ok(rwReplies.length >= 1, "expected Rversion reply over vsock");
		assert.equal(rwReplies[0]!.body[4], P9.Rversion);

		table.shutdown();
		vsockHost.shutdown();
	});

	test("worker mode registers pre-boot 9P exports on port 564 BEFORE posting boot message to worker", async () => {
		const events: string[] = [];
		let onMessage!: (m: FromWorker) => void;
		let bootCmdlineAppend: string | undefined;

		const endpoint: WorkerEndpoint = {
			post(msg: ToWorker) {
				if (msg.t === "boot") {
					bootCmdlineAppend = msg.spec.cmdlineAppend;
					events.push("worker:post-boot");
					// Immediately send a guest VSOCK_OP_REQUEST to port 564 as if /init ran at t=0.
					onMessage({ t: "vsock-ready", guestCid: VSOCK_GUEST_CID, rxMax: 65536 });
					onMessage({
						t: "vsock",
						packets: [
							encodeVsockPacket({
								srcCid: VSOCK_GUEST_CID,
								dstCid: VSOCK_HOST_CID,
								srcPort: 30001,
								dstPort: P9_PORT,
								type: VSOCK_TYPE_STREAM,
								op: VSOCK_OP_REQUEST,
								flags: 0,
								bufAlloc: 262144,
								fwdCnt: 0,
							}),
						],
					});
					onMessage({
						t: "started",
						cmdline: "console=hvc0 rdinit=/init kw.root9p=linuxroot",
						memoryMiB: 64,
						memory64: false,
						stats: {
							switches: 0,
							idles: 0,
							yields: 0,
							uptimeMs: 0,
							cpus: 1,
							compileMs: 0,
							block: { reads: 0, writes: 0, flushes: 0, discards: 0, async: 0, bytesRead: 0, bytesWritten: 0 },
							jit: { enabled: false, requested: false, compiled: 0, live: 0, maxLive: 0, freed: 0, failed: 0, compileMs: 0, maxCompileMs: 0, bytes: 0, collected: 0, retained: 0, maxRetained: 0, gcNudges: 0, refused: 0 },
						},
						disks: [],
						skipped: [],
					});
				} else if (msg.t === "vsock") {
					for (const p of msg.packets) {
						const h = decodeVsockHeader(p);
						if (h.op === VSOCK_OP_RESPONSE && h.srcPort === P9_PORT) {
							events.push("vsock:accepted-564");
						}
					}
				}
			},
			listen(h) {
				onMessage = h.message;
			},
			terminate() {},
		};

		const mod = new WebAssembly.Module(Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
		const p9Exports = parseP9Exports({ aname: "linuxroot", source: new MemoryFs() }, undefined, true);
		const suffix = root9pCmdlineSuffix({ aname: "linuxroot", source: new MemoryFs(), cache: "none" });
		const vm = await createKernelInWorker(
			{ defaultKernel: () => mod, spawnWorker: () => endpoint },
			{ kernel: mod, shared: false, vsock: true },
			() => {},
			undefined,
			[],
			undefined,
			p9Exports,
			suffix,
		);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(bootCmdlineAppend, "kw.root9p=linuxroot kw.root9p.cache=none");
		assert.ok(events.includes("worker:post-boot"));
		assert.ok(events.includes("vsock:accepted-564"), "port 564 must already be listening when boot is posted");
		// Clean up without waiting for STOP_GRACE_MS.
		onMessage({
			t: "exit",
			result: { code: 0, reason: "done", kind: "halt" },
			stats: vm.stats(),
			disks: [],
		});
		await vm.exited;
	});
});
