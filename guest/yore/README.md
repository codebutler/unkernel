The vsock clients are copied from codebutler/nix-wasm at the following revisions.

| Files under userspace | Revision |
| --- | --- |
| yorectl.c, ninepd.c | e0ef90c05ebfeb864da7709d5d11368c435c0c0e |
| guest-status-notifier.c, x11-tray-bridge.c | 5fdd9c8776ebc5ce2c2a10e05d07c3c7c872c947 |

Run guest/yore/build.sh with Zig 0.16 and Docker with arm64 Linux support.
The four static aarch64 musl programs are staged in guest/base/rootfs.
The tray build links Alpine 3.22's GLib and X11 libraries and builds
GdkPixbuf and Xau static archives from the checksummed sources in the script.
