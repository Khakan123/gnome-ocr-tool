import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var hotKeyManager: HotKeyManager?
    private let ocrClient = OcrClient()
    private var activeOverlay: OverlayWindowController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupStatusBar()
        hotKeyManager = HotKeyManager { [weak self] in
            self?.toggleOverlay()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        ocrClient.shutdown()
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "text.viewfinder", accessibilityDescription: "ScreenLens")
            button.action = #selector(statusItemClicked(_:))
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
    }

    @objc private func statusItemClicked(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            toggleOverlay()
            return
        }
        if event.type == .rightMouseUp {
            showContextMenu()
        } else {
            toggleOverlay()
        }
    }

    private func showContextMenu() {
        let menu = NSMenu()
        menu.addItem(withTitle: "Capture Text (⌘⇧T)", action: #selector(captureMenuItemClicked), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "Quit ScreenLens", action: #selector(quitClicked), keyEquivalent: "q")
        menu.items.forEach { $0.target = self }
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    @objc private func captureMenuItemClicked() {
        toggleOverlay()
    }

    @objc private func quitClicked() {
        NSApp.terminate(nil)
    }

    private func toggleOverlay() {
        if let existing = activeOverlay {
            existing.dismiss()
            activeOverlay = nil
            return
        }

        // Pick the screen currently under the mouse pointer.
        let mouse = NSEvent.mouseLocation
        let targetScreen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main ?? NSScreen.screens.first
        guard let screen = targetScreen else { return }

        guard let controller = OverlayWindowController(
            screen: screen,
            ocrClient: ocrClient,
            onClosed: { [weak self] in
                self?.activeOverlay = nil
            }
        ) else {
            let alert = NSAlert()
            alert.messageText = "Screen Recording Permission Required"
            alert.informativeText =
                "ScreenLens needs Screen Recording permission to capture your screen. " +
                "Enable it in System Settings → Privacy & Security → Screen & System Audio Recording."
            alert.runModal()
            return
        }

        activeOverlay = controller
        controller.present()
    }
}
