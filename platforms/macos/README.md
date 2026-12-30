# ScreenLens for macOS (Native Swift / AppKit)

A native macOS menu bar app (`NSStatusBar` + `NSPanel` + `NSVisualEffectView`) built with Swift Package Manager—opens directly in **Xcode** with zero third-party Swift dependencies.

## Prerequisites

1. **macOS 13+** and **Xcode 15+** (or Xcode Command Line Tools).
2. **Python 3** with **Pillow**:
   ```bash
   pip3 install Pillow
   ```
3. **Chrome ScreenAI component** (one-time):
   * Open Google Chrome or Chromium, visit `chrome://components`, find **Screen AI**, and click **Check for update**.
   * From the repo root, run:
     ```bash
     python3 -m core.setup_screen_ai
     ```

## Build & Run in Xcode

```bash
open platforms/macos/Package.swift
```

1. In Xcode, select the **ScreenLens** scheme and **My Mac**.
2. Press **`⌘ + R`** to build and run.
3. Click the **`text.viewfinder`** icon in your macOS menu bar, or press **`⌘ + Shift + T`**.

*(If you move the built binary outside the repo, set the `SCREENLENS_ROOT` environment variable in your Xcode scheme to the path of the cloned `screenlens` repository so `OcrClient.swift` can locate `core/daemon.py`.)*

## Build from Terminal

```bash
cd platforms/macos
swift build -c release
.build/release/ScreenLens
```

## Permissions

The first time you capture, macOS will ask for **Screen Recording** permission (System Settings → Privacy & Security → Screen & System Audio Recording). Global hotkey `⌘ + Shift + T` uses Carbon `RegisterEventHotKey` and does **not** require Accessibility permission.

## Controls

* **Left-click menu bar icon** or **`⌘ + Shift + T`** — open capture overlay
* **Right-click menu bar icon** — menu / Quit
* **Drag** — select OCR region (**hold `Shift`** while dragging to move the box)
* **Click / drag words** — select specific words (`⌘ + Click` toggle, `Shift + Click` range, double-click copies one word)
* **`⌘ + A`** — select all words · **`⌘ + C`** / **`Return`** — copy to clipboard · **`Esc`** / right-click — cancel
