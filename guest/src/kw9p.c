// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kw9p: mount a file system the host serves over 9P2000.L on AF_VSOCK
 * (static aarch64 musl), `kwbox 9p` in the base's kw layer (kwbox.c).
 * The host side is js/core/9p.ts (the SDK's vm.mount(), createKernel({ mounts })
 * and early-boot 9P root mounts from /init).
 *
 *   kw9p NAME MOUNTPOINT [ro | rw | -o OPT[,OPT...] | OPT]...
 *
 * Creates MOUNTPOINT (and its parents) if missing, refuses one that is
 * already a mount point (EBUSY), connects to the host (CID 2, port 564 or
 * port=N) and mounts 9p with trans=fd on that socket, source "kw9p:NAME".
 *
 * Default mount options (preserved verbatim for `kw9p NAME MOUNTPOINT [ro]`):
 *
 *   trans=fd,rfdno=S,wfdno=S,version=9p2000.L,aname=NAME,
 *   cache=readahead,metatimeout=1000,noxattr,access=client,msize=131072
 *
 * Supported options (comma-separated in -o or as arguments after MOUNTPOINT):
 *   ro | rw                         read-only or read-write mount
 *   cache=none|readahead|loose|mmap|fscache
 *                                   9p client caching mode (default readahead)
 *   metatimeout=MS                  dentry/attr revalidation timeout in ms
 *                                   (default 1000 for cache=readahead, omitted
 *                                   for other cache modes; positive values are
 *                                   refused with non-readahead cache modes
 *                                   because v9fs rejects metatimeout with
 *                                   CACHE_WRITEBACK and it conflicts with none)
 *   msize=BYTES                     9P message size (4096..4194304, default 131072)
 *   xattr | noxattr                 enable or disable 9P2000.L xattrs (default noxattr)
 *   posixacl                        enable POSIX ACLs (implies xattr)
 *   access=client|any|user|UID      v9fs access model (default client)
 *   port=PORT                       host AF_VSOCK port (1..65535, default 564)
 *   trans=vsock|fd, version=9p2000.L accepted for compatibility with rootflags
 *
 * The kernel's 9p client holds its own references to the socket, so kw9p exits
 * after the mount; unmounting closes the connection. Exit 0, or 1 with
 * "kw9p: <what>: <error> (errno N)" on stderr (the SDK maps N), 2 for bad
 * usage.
 */
#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define KW9P_PORT 564
#define KW9P_DEFAULT_MSIZE 131072u
#define KW9P_MIN_MSIZE 4096u
#define KW9P_MAX_MSIZE (4u * 1024u * 1024u)
#define KW9P_DEFAULT_METATIMEOUT 1000u
#define KW9P_MAX_METATIMEOUT 3600000u
#define KW9P_MAX_NAME 128

struct kw9p_opts {
	unsigned long flags;
	unsigned int port;
	unsigned int msize;
	unsigned int metatimeout;
	int metatimeout_set;
	int xattr;
	int noxattr_explicit;
	int posixacl;
	char cache[16];
	char access[32];
};

static int fail(const char *what, const char *arg)
{
	int e = errno;

	fprintf(stderr, "kw9p: %s%s%s: %s (errno %d)\n", what, arg ? " " : "", arg ? arg : "", strerror(e), e);
	return 1;
}

static int bad_usage(const char *reason)
{
	if (reason)
		fprintf(stderr, "kw9p: %s\n", reason);
	fprintf(stderr, "usage: kwbox 9p NAME MOUNTPOINT [ro | rw | -o OPT[,OPT...]]\n");
	return 2;
}

static int parse_u32(const char *s, unsigned int min, unsigned int max, unsigned int *out)
{
	char *end = NULL;
	unsigned long v;

	if (!s || !isdigit((unsigned char)*s))
		return -1;
	errno = 0;
	v = strtoul(s, &end, 10);
	if (errno || !end || *end != '\0' || v < min || v > max)
		return -1;
	*out = (unsigned int)v;
	return 0;
}

static int valid_cache_mode(const char *v)
{
	return !strcmp(v, "none") || !strcmp(v, "readahead") || !strcmp(v, "loose") ||
	       !strcmp(v, "mmap") || !strcmp(v, "fscache");
}

static int valid_access_mode(const char *v)
{
	unsigned int uid;

	if (!strcmp(v, "client") || !strcmp(v, "any") || !strcmp(v, "user"))
		return 1;
	return parse_u32(v, 0, UINT_MAX, &uid) == 0;
}

static int apply_option(struct kw9p_opts *o, const char *tok, size_t len)
{
	char buf[128];
	const char *val;

	if (len == 0)
		return 0;
	if (len >= sizeof(buf))
		return bad_usage("mount option too long");
	memcpy(buf, tok, len);
	buf[len] = '\0';

	if (!strcmp(buf, "ro")) {
		o->flags |= MS_RDONLY;
		return 0;
	}
	if (!strcmp(buf, "rw")) {
		o->flags &= ~MS_RDONLY;
		return 0;
	}
	if (!strcmp(buf, "xattr")) {
		o->xattr = 1;
		o->noxattr_explicit = 0;
		return 0;
	}
	if (!strcmp(buf, "noxattr")) {
		o->xattr = 0;
		o->noxattr_explicit = 1;
		return 0;
	}
	if (!strcmp(buf, "posixacl")) {
		o->posixacl = 1;
		o->xattr = 1;
		return 0;
	}
	if (!strncmp(buf, "cache=", 6)) {
		val = buf + 6;
		if (!valid_cache_mode(val))
			return bad_usage("invalid cache mode (expected none, readahead, loose, mmap, or fscache)");
		strcpy(o->cache, val);
		return 0;
	}
	if (!strncmp(buf, "metatimeout=", 12)) {
		if (parse_u32(buf + 12, 0, KW9P_MAX_METATIMEOUT, &o->metatimeout))
			return bad_usage("invalid metatimeout (expected 0..3600000 ms)");
		o->metatimeout_set = 1;
		return 0;
	}
	if (!strncmp(buf, "msize=", 6)) {
		if (parse_u32(buf + 6, KW9P_MIN_MSIZE, KW9P_MAX_MSIZE, &o->msize))
			return bad_usage("invalid msize (expected 4096..4194304)");
		return 0;
	}
	if (!strncmp(buf, "access=", 7)) {
		val = buf + 7;
		if (!valid_access_mode(val) || strlen(val) >= sizeof(o->access))
			return bad_usage("invalid access mode (expected client, any, user, or numeric uid)");
		strcpy(o->access, val);
		return 0;
	}
	if (!strncmp(buf, "port=", 5)) {
		if (parse_u32(buf + 5, 1, 65535, &o->port))
			return bad_usage("invalid port (expected 1..65535)");
		return 0;
	}
	if (!strncmp(buf, "trans=", 6)) {
		val = buf + 6;
		if (strcmp(val, "vsock") && strcmp(val, "fd"))
			return bad_usage("unsupported trans (kw9p uses AF_VSOCK trans=fd)");
		return 0;
	}
	if (!strncmp(buf, "version=", 8)) {
		if (strcmp(buf + 8, "9p2000.L"))
			return bad_usage("unsupported version (expected 9p2000.L)");
		return 0;
	}
	fprintf(stderr, "kw9p: unknown option '%s'\n", buf);
	return bad_usage(NULL);
}

static int apply_option_list(struct kw9p_opts *o, const char *list)
{
	const char *p = list, *comma;
	int rc;

	while (*p) {
		comma = strchr(p, ',');
		if (!comma)
			return apply_option(o, p, strlen(p));
		rc = apply_option(o, p, (size_t)(comma - p));
		if (rc)
			return rc;
		p = comma + 1;
	}
	return 0;
}

static int validate_opts(struct kw9p_opts *o)
{
	int is_readahead = !strcmp(o->cache, "readahead");

	if (o->posixacl && o->noxattr_explicit)
		return bad_usage("posixacl cannot be combined with noxattr");
	if (o->metatimeout_set) {
		if (o->metatimeout > 0 && !is_readahead)
			return bad_usage("metatimeout requires cache=readahead");
	} else {
		o->metatimeout = is_readahead ? KW9P_DEFAULT_METATIMEOUT : 0;
	}
	return 0;
}

static int format_mount_data(char *data, size_t size, int fd, const char *name, const struct kw9p_opts *o)
{
	int n;

	n = snprintf(data, size, "trans=fd,rfdno=%d,wfdno=%d,version=9p2000.L,aname=%s,cache=%s",
		     fd, fd, name, o->cache);
	if (n < 0 || (size_t)n >= size)
		return -1;
	if (o->metatimeout > 0) {
		int k = snprintf(data + n, size - (size_t)n, ",metatimeout=%u", o->metatimeout);
		if (k < 0 || (size_t)(n + k) >= size)
			return -1;
		n += k;
	}
	if (!o->xattr) {
		int k = snprintf(data + n, size - (size_t)n, ",noxattr");
		if (k < 0 || (size_t)(n + k) >= size)
			return -1;
		n += k;
	}
	if (o->posixacl) {
		int k = snprintf(data + n, size - (size_t)n, ",posixacl");
		if (k < 0 || (size_t)(n + k) >= size)
			return -1;
		n += k;
	}
	{
		int k = snprintf(data + n, size - (size_t)n, ",access=%s,msize=%u", o->access, o->msize);
		if (k < 0 || (size_t)(n + k) >= size)
			return -1;
	}
	return 0;
}

/* mkdir -p */
static int mkdirs(char *path)
{
	struct stat st;
	char *p;

	for (p = path + 1; *p; p++) {
		if (*p != '/')
			continue;
		*p = 0;
		if (mkdir(path, 0755) && errno != EEXIST)
			return -1;
		*p = '/';
	}
	if (mkdir(path, 0755) && errno != EEXIST)
		return -1;
	if (stat(path, &st))
		return -1;
	if (!S_ISDIR(st.st_mode)) {
		errno = ENOTDIR;
		return -1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = KW9P_PORT };
	struct kw9p_opts o = {
		.flags = 0,
		.port = KW9P_PORT,
		.msize = KW9P_DEFAULT_MSIZE,
		.metatimeout = 0,
		.metatimeout_set = 0,
		.xattr = 0,
		.noxattr_explicit = 0,
		.posixacl = 0,
		.cache = "readahead",
		.access = "client",
	};
	const char *name, *dir;
	char data[512], source[192], path[4096];
	struct stat st, pst;
	int i, s, rc;

	if (argc < 3 || !*argv[1] || strchr(argv[1], ',') || strlen(argv[1]) > KW9P_MAX_NAME ||
	    argv[2][0] != '/' || strlen(argv[2]) >= sizeof(path) - 4)
		return bad_usage(NULL);
	name = argv[1];
	dir = argv[2];

	for (i = 3; i < argc; i++) {
		if (!strcmp(argv[i], "-o")) {
			if (i + 1 >= argc)
				return bad_usage("-o requires an argument");
			rc = apply_option_list(&o, argv[++i]);
		} else if (!strncmp(argv[i], "-o", 2) && argv[i][2] != '\0') {
			rc = apply_option_list(&o, argv[i] + 2);
		} else {
			rc = apply_option_list(&o, argv[i]);
		}
		if (rc)
			return rc;
	}
	rc = validate_opts(&o);
	if (rc)
		return rc;
	a.svm_port = o.port;

	strcpy(path, dir);
	if (mkdirs(path))
		return fail("mkdir", dir);
	snprintf(path, sizeof(path), "%s/..", dir);
	if (stat(dir, &st) || stat(path, &pst))
		return fail("stat", dir);
	if (st.st_dev != pst.st_dev || st.st_ino == pst.st_ino) {
		errno = EBUSY;
		return fail("already a mount point:", dir);
	}

	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0)
		return fail("socket", NULL);
	if (connect(s, (struct sockaddr *)&a, sizeof(a))) {
		int e = errno;
		close(s);
		errno = e;
		return fail("connect to the host's 9p server", NULL);
	}
	if (format_mount_data(data, sizeof(data), s, name, &o)) {
		close(s);
		errno = ENAMETOOLONG;
		return fail("mount options", name);
	}
	if (snprintf(source, sizeof(source), "kw9p:%s", name) >= (int)sizeof(source)) {
		close(s);
		errno = ENAMETOOLONG;
		return fail("mount source", name);
	}
	if (mount(source, dir, "9p", o.flags, data)) {
		int e = errno;
		close(s);
		errno = e;
		return fail("mount", name);
	}
	return 0;
}
