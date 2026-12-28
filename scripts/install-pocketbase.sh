#!/bin/sh
# Installs the PocketBase release archive for <version> and <arch> into <destination>.
# The archive's SHA-256 must match the entry for its own name in pocketbase-checksums.txt
# (next to this script) before anything is extracted. No other checksum input exists.
set -eu

[ "$#" -eq 3 ] || { echo "usage: install-pocketbase.sh <version> <arch> <destination>" >&2; exit 2; }
version="$1"
arch="$2"
destination="$3"
case "$version" in *[!0-9.]*|'') echo "invalid version: $version" >&2; exit 2 ;; esac
case "$arch" in amd64|arm64|armv7) ;; *) echo "unsupported architecture: $arch" >&2; exit 2 ;; esac

here="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
name="pocketbase_${version}_linux_${arch}.zip"
url="https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/v${version}/${name}"

expected="$(awk -v n="$name" '$2 == n { print $1 }' "$here/pocketbase-checksums.txt")"
[ -n "$expected" ] && [ "$(printf '%s\n' "$expected" | wc -l)" -eq 1 ] || { echo "no single pinned SHA-256 for $name" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
curl --fail --silent --show-error --location --retry 3 --output "$work/$name" "$url"
actual="$(sha256sum "$work/$name" | awk '{ print $1 }')"
[ "$actual" = "$expected" ] || { echo "SHA-256 mismatch for $name: expected $expected, got $actual" >&2; exit 1; }

mkdir -p "$destination"
unzip -q -o "$work/$name" pocketbase -d "$destination"
