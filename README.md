<img src="assets/icon.svg" width="64" height="64" alt="">

# gnome-ocr-tool

A GNOME Shell extension (GNOME 50–51, tested on 51.1) that brings a **Windows PowerToys Text Extractor**-style screen OCR overlay to Linux, powered locally by **Google Chrome's ScreenAI** OCR engine (no browser window required).

## Features

* **Top-bar button & global shortcut**: Click the scanner icon in your GNOME top bar or press **`Super + Shift + T`** (configurable in extension preferences).
* **PowerToys-style capture overlay**:
  * Freezes your screen behind a dimmed 4-mask overlay with a clear selection window and Adwaita accent border.
  * Hold **`Shift`** while dragging to reposition the selection box.
  * Floating top-center toolbar with **Single line**, **Table** (tab-separated columns), **Copy all**, **New area**, and **Close (`Esc`)** controls.
* **In-place interactive text selection**:
  * After releasing the mouse, detected words are highlighted directly over their exact positions on screen.
  * **Click or drag across words** to select specific text (`Ctrl + Click` to toggle individual words, `Ctrl + A` to select all, **double-click** a word to copy it immediately).
  * Press **`Ctrl + C`** or **`Enter`** (or click **Copy Selected / Copy All**) to copy to your clipboard.
* **Fast local Chrome ScreenAI backend**:
  * Calls `libchromescreenai.so` directly from Python via `ctypes` (adapted from [`sergiocorreia/clv-locro`](https://github.com/sergiocorreia/clv-locro)).
  * Runs as a lightweight persistent background worker so the OCR model stays warm in memory.

## Prerequisites

1. **Python 3** with **Pillow** (`python3-pillow` / `pip install Pillow`).
2. **A C compiler** (`gcc` or `clang`) for a one-time 4-line stub library (`_chromium_stubs.so`) needed to load `libchromescreenai.so` outside Chromium:
   ```bash
   # Fedora
   sudo dnf install gcc python3-pillow

   # Ubuntu / Debian
   sudo apt install gcc python3-pil
   ```
3. **Chrome ScreenAI component**:
   * Open Google Chrome or Chromium, visit `chrome://components`, find **Screen AI**, and click **Check for update**.
   * Then copy the component + compile the stub once:
     ```bash
     python3 -m backend.ocr_daemon --setup
     ```
   * Check status anytime with:
     ```bash
     python3 -m backend.ocr_daemon --status
     ```

## Installation

```bash
chmod +x install.sh
./install.sh
gnome-extensions enable gnome-ocr-tool@khakan.github.io
```

> On Wayland, if GNOME Shell doesn't recognize a brand-new extension immediately, log out and log back in, then run `gnome-extensions enable gnome-ocr-tool@khakan.github.io`.

## Standalone CLI

You can also test the ScreenAI backend directly from the terminal:

```bash
python3 -m backend.ocr_daemon --ocr screenshot.png
python3 -m backend.ocr_daemon --ocr screenshot.png --mode single_line
python3 -m backend.ocr_daemon --ocr screenshot.png --mode table --json
```

## Architecture

```text
extension/gnome-ocr-tool@khakan.github.io/
├── extension.js      # Top-bar button, Super+Shift+T shortcut, lifecycle
├── overlay.js        # Frozen screen overlay, 4-mask selector, toolbar, in-place word selection
├── ocrClient.js      # Long-lived Gio.Subprocess JSON-line RPC client
├── prefs.js          # Adwaita preferences (shortcut, mode, auto-close, ScreenAI path)
├── stylesheet.css    # Dark frosted Adwaita styling
└── schemas/          # GSettings schema

backend/
├── screen_ai.py      # ctypes wrapper for libchromescreenai.so + protobuf decoder
├── formatter.py      # Default, single-line, and table formatting modes
├── setup_screen_ai.py# Copies ScreenAI from Chrome/Chromium and builds _chromium_stubs.so
└── ocr_daemon.py     # Persistent stdin/stdout JSON-line OCR worker & CLI
```

## Credits

* ScreenAI `ctypes` interface and `VisualAnnotation` protobuf decoder adapted from [`sergiocorreia/clv-locro`](https://github.com/sergiocorreia/clv-locro) (MIT License).
* Overlay UI inspired by [Microsoft PowerToys Text Extractor](https://github.com/microsoft/PowerToys/tree/main/src/modules/PowerOCR).
