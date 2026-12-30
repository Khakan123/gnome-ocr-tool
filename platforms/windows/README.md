# ScreenLens for Windows (Native C# / WPF)

A native Windows system tray app (.NET 8 WPF) with a PowerToys Text Extractor-style overlay and in-place interactive word selection powered by Chrome's local `chrome_screen_ai.dll`.

## Prerequisites

1. **.NET 8 SDK** (or Visual Studio 2022 with `.NET desktop development` workload).
2. **Python 3** with **Pillow**:
   ```powershell
   pip install Pillow
   ```
3. **Chrome ScreenAI component** (one-time):
   * Open Google Chrome or Chromium, visit `chrome://components`, find **Screen AI**, and click **Check for update**.
   * From the repo root, run:
     ```powershell
     python -m core.setup_screen_ai
     ```

## Build & Run

From Visual Studio, open `platforms/windows/ScreenLens.csproj` and press **F5**.

Or from PowerShell:
```powershell
cd platforms/windows
dotnet run
```

## Controls

* **Left-click system tray icon** or **`Win + Shift + T`** — open capture overlay
* **Right-click system tray icon** — menu / Quit
* **Drag** — select OCR region (**hold `Shift`** while dragging to move the box)
* **Click / drag words** — select specific words (`Ctrl + Click` toggle, `Shift + Click` range, double-click copies one word)
* **`Ctrl + A`** — select all words · **`Ctrl + C`** / **`Enter`** — copy to clipboard · **`Esc`** / right-click — cancel
