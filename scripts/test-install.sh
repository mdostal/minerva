#!/usr/bin/env bash
# Test the committed candidate in a clean container, without publishing it.
# Optional argument: npm version to test (for example: 10).
set -euo pipefail
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
docker run --rm -i -v "$repo_root:/source:ro" node:24-bookworm bash -s -- "${1:-}" <<'CONTAINER'
set -euo pipefail
if [ -n "$1" ]; then npm install --global "npm@$1"; fi
# The mounted candidate is read-only; trust only this path for the local clone.
git config --global --add safe.directory /source
export MINERVA_INSTALL_REPO=file:///source
export MINERVA_INSTALL_ROOT="$HOME/source with spaces"
export npm_config_cache="$HOME/install-cache"
curl -fsSL file:///source/scripts/install.sh | bash
# A fresh process outside the checkout must work with the install cache gone,
# including when npx cannot download a replacement runner.
rm -rf "$npm_config_cache"
mkdir /outside
cd /outside
export npm_config_offline=true
command -v minerva
printf '%s\n' '{"method":"capabilities"}' | minerva > /capabilities.json
node --input-type=module -e '
import fs from "node:fs";
const response = JSON.parse(fs.readFileSync("/capabilities.json", "utf8"));
if (!response.result || response.error) throw new Error("capabilities failed");
console.log("installed minerva capabilities: OK");
'
CONTAINER
