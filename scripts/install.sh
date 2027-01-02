#!/usr/bin/env bash
# Canonical installer; published as-is at the site root after owner approval.
# Keep the source checkout: npm's global Git install can link into a deleted temp clone.
set -euo pipefail

REPO="${MINERVA_INSTALL_REPO:-https://github.com/mdostal/minerva.git}"
INSTALL_ROOT="${MINERVA_INSTALL_ROOT:-$HOME/.minerva/cli}"

echo 'Minerva runs Claude with bypassPermissions: planning runs skip Claude permission prompts.'
echo 'Only run it with repositories and tools you trust.'

for tool in node npm git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: $tool is required (Node >=20.19)." >&2
    exit 1
  fi
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 20 || (major === 20 && minor < 19)) process.exit(1)' || {
  echo 'error: Node >=20.19 is required.' >&2
  exit 1
}

BIN_DIR="${MINERVA_BIN_DIR:-$(npm prefix --global)/bin}"
mkdir -p "$INSTALL_ROOT" "$BIN_DIR"
INSTALL_ROOT="$(cd "$INSTALL_ROOT" && pwd)"
BIN_DIR="$(cd "$BIN_DIR" && pwd)"
if [ ! -w "$BIN_DIR" ]; then
  echo 'error: bin directory is not writable; set MINERVA_BIN_DIR to a writable directory on PATH.' >&2
  exit 1
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "error: add $BIN_DIR to PATH before installing (or set MINERVA_BIN_DIR to a directory already on PATH)." >&2; exit 1 ;;
esac

# Each installation gets its own persistent checkout; never overwrite local edits.
checkout="$(mktemp -d "$INSTALL_ROOT/install.XXXXXXXX")"
echo '-- installing into a persistent checkout'
git clone --depth 1 "$REPO" "$checkout"
# tsx is a dev dependency used by the CLI. Optional private integrations are not required.
npm --prefix "$checkout" ci --include=dev --omit=optional

launcher="$(mktemp "$BIN_DIR/.minerva.XXXXXXXX")"
trap 'rm -f "$launcher"' EXIT
{
  printf '#!/usr/bin/env bash\n'
  printf 'exec node %q %q "$@"\n' "$checkout/node_modules/tsx/dist/cli.mjs" "$checkout/bin/minerva.ts"
} > "$launcher"
chmod +x "$launcher"
# Verify the actual launcher before replacing an existing command.
printf '%s\n' '{"method":"capabilities"}' | "$launcher"
mv -f "$launcher" "$BIN_DIR/minerva"

# curl | bash uses stdin for this script, not for agent setup.
echo '-- wiring up any agent CLIs already on this machine'
"$BIN_DIR/minerva" agent init </dev/null

echo "Done. minerva is installed in $BIN_DIR; source is retained in $checkout."
echo "Run 'minerva agent status' to see registered agents."
