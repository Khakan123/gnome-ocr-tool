# ScreenLens for GNOME Shell (50–51)

A native GNOME Shell extension (`screenlens@khakan.github.io`) using Wayland-native `Shell.Screenshot` and Clutter gestures.

## Prerequisites

1. **Python 3** with **Pillow** and a C compiler (`gcc` or `clang`) for the one-time 4-line Linux stub (`_chromium_stubs.so`):
   ```bash
   # Fedora
   sudo dnf install gcc python3-pillow

   # Ubuntu / Debian
   sudo apt install gcc python3-pil
   ```
2. **Chrome ScreenAI component**:
   * Open Chrome or Chromium, visit `chrome://components`, find **Screen AI**, and click **Check for update**.
   * Run:
     ```bash
     python3 -m core.setup_screen_ai
     ```

## Install

```bash
chmod +x platforms/gnome/install.sh
./platforms/gnome/install.sh
gnome-extensions enable screenlens@khakan.github.io
```

*(On Wayland, log out and back in if GNOME Shell has not discovered the new extension yet—or test immediately in a nested window with `dbus-run-session -- gnome-shell --devkit --wayland`.)*
