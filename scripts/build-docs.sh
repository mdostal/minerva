#!/usr/bin/env bash
# Build the docs site: stage the process/design artifacts, then run a strict MkDocs build.
# Output: .docs-site/ (override with DOCS_SITE_DIR). Needs: pip install -r requirements.txt
# Pass "serve" to preview locally instead of building.
set -euo pipefail
cd "$(dirname "$0")/.."
PYTHON="${PYTHON:-python3}"
"$PYTHON" scripts/docs_sync.py
if [ "${1:-build}" = "serve" ]; then
  exec "$PYTHON" -m mkdocs serve
fi
exec "$PYTHON" -m mkdocs build --strict --site-dir "${DOCS_SITE_DIR:-.docs-site}"
