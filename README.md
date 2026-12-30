<img src="assets/icon.svg" width="64" height="64" alt="">

# ScreenLens

Cross-platform **PowerToys Text Extractor**-style screen OCR powered locally by **Google Chrome's ScreenAI** engine (no browser window, no cloud API, no Tesseract).

Draw a box anywhere on your screen to extract text and **select/copy individual words in-place** directly over the frozen screenshot.

## Supported Platforms

| Platform | Implementation | Guide |
| --- | --- | --- |
| **macOS** | Native Swift / AppKit menu bar app (opens in Xcode) | [`platforms/macos/README.md`](platforms/macos/README.md) |
| **Windows** | Native C# / WPF (.NET 8) system tray app | [`platforms/windows/README.md`](platforms/windows/README.md) |
| **GNOME (Linux)** | Native GNOME Shell 50–51 extension (Wayland) | [`platforms/gnome/README.md`](platforms/gnome/README.md) |
| **More (KDE, Hyprland, …)** | Any frontend can speak the JSON-line protocol | [`platforms/README.md`](platforms/README.md) |

## Features

* **Native screenshot-style capture overlay** on every OS:
  * Freezes your screen behind a dimmed 4-mask overlay with a clear selection window and accent border.
  * Hold **`Shift`** while dragging to reposition the selection box.
  * Floating top-center toolbar with **Single line**, **Table** (tab-separated columns), **Copy all**, **New area**, and **Close (`Esc`)**.
* **In-place interactive word selection**:
  * Detected words highlight directly over their exact positions on screen.
  * Click or drag across words to select a range, double-click a word to copy it immediately, or press **`Ctrl/⌘ + A`** and **`Ctrl/⌘ + C`** / **`Enter`**.
* **Fast local Chrome ScreenAI core (`core/`)**:
  * Calls Chrome's native `libchromescreenai.so` (Linux/macOS) or `chrome_screen_ai.dll` (Windows) directly via Python `ctypes` (adapted from [`sergiocorreia/clv-locro`](https://github.com/sergiocorreia/clv-locro)).
  * Stays warm in memory as a lightweight background JSON-line daemon for instant OCR.

## Quick Setup (Chrome ScreenAI Core)

1. Install Python 3 + Pillow:
   ```bash
   pip install Pillow
   ```
   *(Linux also needs `gcc` once to compile a 4-line Chromium symbol stub.)*
2. Open **Google Chrome** or **Chromium**, visit `chrome://components`, find **Screen AI**, and click **Check for update**.
3. Copy ScreenAI into ScreenLens's data folder:
   ```bash
   python3 -m core.setup_screen_ai
   ```
4. Follow the build/install guide for your OS in [`platforms/`](platforms/).

## Standalone CLI

Test the OCR core directly on any image:

```bash
python3 -m core.daemon --status
python3 -m core.daemon --ocr screenshot.png
python3 -m core.daemon --ocr screenshot.png --mode single_line
python3 -m core.daemon --ocr screenshot.png --mode table --json
```

## Repository Structure

```text
screenlens/
├── core/                      # Shared cross-platform Chrome ScreenAI engine & JSON-line daemon
│   ├── screen_ai.py           # ctypes wrapper (Linux .so, macOS .so, Windows .dll) + protobuf decoder
│   ├── formatter.py           # Default, single-line, and table formatting modes
│   ├── setup_screen_ai.py     # Cross-platform Chrome ScreenAI discovery & copy helper
│   └── daemon.py              # Persistent stdin/stdout JSON-line worker & CLI
├── platforms/
│   ├── macos/                 # Native Swift / AppKit menu bar app (Xcode Package.swift)
│   ├── windows/               # Native C# / WPF (.NET 8) system tray app
│   ├── gnome/                 # Native GNOME Shell 50–51 extension + install.sh
│   └── README.md              # Protocol spec for adding KDE, Hyprland, Sway, etc.
└── tests/
    └── test_core.py           # Unit tests for protobuf decoding, formatter, and daemon protocol
```

## Credits

* ScreenAI `ctypes` interface and `VisualAnnotation` protobuf decoder adapted from [`sergiocorreia/clv-locro`](https://github.com/sergiocorreia/clv-locro) (MIT License).
* Overlay UX inspired by [Microsoft PowerToys Text Extractor](https://github.com/microsoft/PowerToys/tree/main/src/modules/PowerOCR).
