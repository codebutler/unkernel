# SPDX-License-Identifier: GPL-2.0-or-later
# Publish the user session bus to login shells on a desktop boot.

if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -O /run/user/1000 ] && [ -S /run/user/1000/bus ]; then
	export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
fi
