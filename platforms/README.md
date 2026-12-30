# ScreenLens Platforms

Every platform frontend in `platforms/<name>/` is a native UI wrapper that talks to the shared cross-platform Chrome ScreenAI engine in [`core/`](../core/).

## Existing Platforms

| Platform | Directory | Stack | Trigger |
| --- | --- | --- | --- |
| **GNOME (Linux)** | [`platforms/gnome/`](gnome/) | GJS / Clutter / St (GNOME 50–51) | Top-bar button or `Super + Shift + T` |
| **macOS** | [`platforms/macos/`](macos/) | Native Swift / AppKit (Xcode SPM) | Menu bar icon or `⌘ + Shift + T` |
| **Windows** | [`platforms/windows/`](windows/) | Native C# / WPF (.NET 8) | System tray icon or `Win + Shift + T` |

## Adding a New Platform (KDE Plasma, Hyprland, Sway, etc.)

Any new frontend only needs to:
1. Capture the screen and display the selection overlay.
2. Spawn a long-lived child process:
   ```bash
   python3 -m core.daemon --serve
   ```
3. Exchange newline-delimited JSON over stdin/stdout:

**Request:**
```json
{
  "id": 1,
  "cmd": "ocr",
  "image_path": "/tmp/capture.png",
  "crop": {"x": 100, "y": 200, "width": 420, "height": 160},
  "stage_size": {"width": 1920, "height": 1080},
  "mode": "default"
}
```
* `crop` is optional (`null` = OCR the entire `image_path`).
* `stage_size` is optional; when provided, returned bounding boxes are scaled from image pixels back into logical screen coordinates (HiDPI-safe).
* `mode` is `"default"`, `"single_line"`, or `"table"`.

**Response:**
```json
{
  "id": 1,
  "ok": true,
  "text": "Hello world",
  "lines": [
    {
      "text": "Hello world",
      "block_id": 0,
      "bbox": {"x": 112.0, "y": 218.0, "width": 140.0, "height": 22.0},
      "words": [
        {"text": "Hello", "bbox": {"x": 112.0, "y": 218.0, "width": 64.0, "height": 22.0}},
        {"text": "world", "bbox": {"x": 182.0, "y": 218.0, "width": 70.0, "height": 22.0}}
      ]
    }
  ]
}
```
