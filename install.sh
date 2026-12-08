#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="dock-stats@zbq"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

glib-compile-schemas "$ROOT_DIR/schemas"

gnome-extensions pack "$ROOT_DIR" \
  --force \
  --out-dir="$BUILD_DIR" \
  --extra-source=metrics.js \
  --extra-source=dockWidget.js \
  --schema=schemas/org.gnome.shell.extensions.dock-stats.gschema.xml

gnome-extensions install --force "$BUILD_DIR/$UUID.shell-extension.zip"
if ! gnome-extensions enable "$UUID" 2>/dev/null; then
  python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
raw = subprocess.check_output(['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions'], text=True).strip()
exts = [] if raw.startswith('@as') else ast.literal_eval(raw)
if uuid not in exts:
    exts.append(uuid)
    subprocess.check_call(['gsettings', 'set', 'org.gnome.shell', 'enabled-extensions', repr(exts)])
PY
fi

echo "Installed and enabled $UUID."
