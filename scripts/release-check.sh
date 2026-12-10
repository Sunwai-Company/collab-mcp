#!/usr/bin/env bash
# Usage: bash scripts/release-check.sh <tarball> <outdir>
#
# Checks a packed tarball the way a customer receives it: extracts it, resolves its production
# dependencies as `npm install` would (lockfile only, no scripts, nothing installed), fails on a
# high or critical advisory, writes a CycloneDX SBOM and a SHA256SUMS file for the tarball and the
# SBOM. Outputs: <outdir>/<name>-<version>.cdx.json and <outdir>/SHA256SUMS (file names only, so
# `sha256sum -c SHA256SUMS` works next to the downloaded release files).
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: bash scripts/release-check.sh <tarball> <outdir>" >&2
  exit 2
fi
tarball=$1
outdir=$2
if [ ! -f "$tarball" ]; then
  echo "release-check: no such tarball: $tarball" >&2
  exit 2
fi

mkdir -p "$outdir"
outdir=$(cd "$outdir" && pwd)
tardir=$(cd "$(dirname "$tarball")" && pwd)
tarname=$(basename "$tarball")

rm -rf "$outdir/pkg"
mkdir -p "$outdir/pkg"
tar -xzf "$tardir/$tarname" -C "$outdir/pkg"

# npm names the SBOM's root component after its folder, so the package goes to a folder named
# like the package: <outdir>/pkg/@sunwai/collab-mcp.
name=$(cd "$outdir/pkg/package" && node -p "require('./package.json').name")
version=$(cd "$outdir/pkg/package" && node -p "require('./package.json').version")
if ! [[ "$name" =~ ^(@[a-z0-9._~-]+/)?[a-z0-9._~-]+$ ]]; then
  echo "release-check: unexpected package name: $name" >&2
  exit 1
fi
pkgdir="$outdir/pkg/$name"
mkdir -p "$(dirname "$pkgdir")"
mv "$outdir/pkg/package" "$pkgdir"

# `@sunwai/collab-mcp` + `0.1.0` -> `sunwai-collab-mcp-0.1.0`, the same stem as the npm tarball.
stem="${name#@}"
stem="${stem/\//-}-$version"
sbom="$stem.cdx.json"

(
  cd "$pkgdir"
  npm install --package-lock-only --ignore-scripts --omit=dev --no-audit --no-fund
  npm audit --omit=dev --audit-level=high
  npm sbom --sbom-format cyclonedx --omit dev --package-lock-only > "$outdir/$sbom"
)

{
  (cd "$tardir" && sha256sum "$tarname")
  (cd "$outdir" && sha256sum "$sbom")
} > "$outdir/SHA256SUMS"

echo "release-check: ok: $outdir/$sbom, $outdir/SHA256SUMS"
