#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
UUID="screenlens@khakan.github.io"
EXT_SRC="${SCRIPT_DIR}/${UUID}"
EXT_DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

echo "Installing ${UUID} -> ${EXT_DEST}"
mkdir -p "${EXT_DEST}"

cp -r "${EXT_SRC}/." "${EXT_DEST}/"
rm -rf "${EXT_DEST}/core"
cp -r "${REPO_DIR}/core" "${EXT_DEST}/core"
find "${EXT_DEST}/core" -name "__pycache__" -type d -exec rm -rf {} +

echo "Compiling GSettings schema..."
glib-compile-schemas "${EXT_DEST}/schemas"

echo "Checking Chrome ScreenAI status..."
if PYTHONPATH="${REPO_DIR}" python3 -m core.daemon --status; then
    echo "ScreenAI is ready."
else
    echo ""
    echo "Note: Chrome ScreenAI is not set up yet."
    echo "Open Chrome/Chromium -> chrome://components -> Screen AI -> Check for update,"
    echo "then run: PYTHONPATH=${REPO_DIR} python3 -m core.daemon --setup"
fi

echo ""
echo "Installation complete!"
echo "Enable the extension with:"
echo "  gnome-extensions enable ${UUID}"
