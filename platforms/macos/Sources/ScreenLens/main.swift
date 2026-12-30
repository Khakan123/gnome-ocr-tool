import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory) // Pure menu bar app (no Dock icon)

let delegate = AppDelegate()
app.delegate = delegate
app.run()
