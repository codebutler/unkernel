#!/usr/bin/env bash
# Rebuild the static ARMv8.0 guest commands with Zig and Alpine's musl toolchain.
set -euo pipefail
cd "$(dirname "$0")"
dst=../base/rootfs/usr/lib/kw/yore
for name in yorectl ninepd; do
	"${ZIG:-zig}" cc -target aarch64-linux-musl -mcpu=generic -static -O2 -s "$name.c" -o "$dst/$name"
done

# Alpine ships static GLib and X11, but only shared pixbuf and Xau.
docker run -i --rm --platform linux/arm64 -v "$(cd ../.. && pwd):/src" -w /src/guest/yore \
	alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f sh -eu <<'BUILD'
apk add build-base linux-headers pkgconf glib-dev glib-static gdk-pixbuf-dev \
	libx11-dev libx11-static libxcb-static libxext-static libxrender-dev \
	libxtst-dev libxtst-static libxi-static pcre2-static zlib-static \
	libpng-static libjpeg-turbo-static util-linux-static libeconf-dev meson samurai xz curl
cd /tmp
curl -fsSLO https://www.x.org/releases/individual/lib/libXau-1.0.12.tar.xz
curl -fsSLO https://download.gnome.org/sources/gdk-pixbuf/2.42/gdk-pixbuf-2.42.12.tar.xz
sha256sum -c <<'SUMS'
74d0e4dfa3d39ad8939e99bda37f5967aba528211076828464d2777d477fc0fb  libXau-1.0.12.tar.xz
b9505b3445b9a7e48ced34760c3bcb73e966df3ac94c95a148cb669ab748e3c7  gdk-pixbuf-2.42.12.tar.xz
SUMS
tar xf libXau-1.0.12.tar.xz
(cd libXau-1.0.12 && ./configure --disable-shared --enable-static && make -j4 && cp .libs/libXau.a /usr/local/lib/)
tar xf gdk-pixbuf-2.42.12.tar.xz
cd gdk-pixbuf-2.42.12
meson setup build --default-library=static -Dintrospection=disabled -Dman=false -Dtests=false \
	-Dbuiltin_loaders=all -Dtiff=disabled -Djpeg=enabled -Dgio_sniffing=false
ninja -C build gdk-pixbuf/libgdk_pixbuf-2.0.a
cd /src/guest/yore
dst=../base/rootfs/usr/lib/kw/yore
cc -O2 -static -s -o "$dst/guest-status-notifier" guest-status-notifier.c \
	$(pkg-config --cflags gio-2.0 gdk-pixbuf-2.0) \
	/tmp/gdk-pixbuf-2.42.12/build/gdk-pixbuf/libgdk_pixbuf-2.0.a \
	-lpng16 -ljpeg $(pkg-config --static --libs gio-2.0) -leconf -lm
cc -O2 -static -s -o "$dst/x11-tray-bridge" x11-tray-bridge.c \
	-L/usr/local/lib $(pkg-config --cflags --static --libs xtst xrender)
BUILD
