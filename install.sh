#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="gnome-ocr-tool@khakan.github.io"
EXT_SRC="${REPO_DIR}/extension/${UUID}"
EXT_DEST="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

echo "Installing ${UUID} -> ${EXT_DEST}"
mkdir -p "${EXT_DEST}"

cp -r "${EXT_SRC}/." "${EXT_DEST}/"
rm -rf "${EXT_DEST}/backend"
cp -r "${REPO_DIR}/backend" "${EXT_DEST}/backend"
find "${EXT_DEST}/backend" -name "__pycache__" -type d -exec rm -rf {} +

echo "Compiling GSettings schema..."
glib-compile-schemas "${EXT_DEST}/schemas"

echo "Checking Chrome ScreenAI status..."
if python3 -m backend.ocr_daemon --status; then
    echo "ScreenAI is ready."
else
    echo ""
    echo "Note: Chrome ScreenAI is not set up yet."
    echo "After opening Chrome/Chromium -> chrome://components -> Screen AI -> Check for update,"
    echo "run: python3 -m backend.ocr_daemon --setup"
fi

echo ""
echo "Installation complete!"
echo "Enable the extension with:"
echo "  gnome-extensions enable ${UUID}"
echo "(On Wayland, log out and back in if GNOME Shell has not discovered the new extension yet.)"
