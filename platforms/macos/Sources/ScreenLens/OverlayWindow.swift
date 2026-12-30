import AppKit

/// Native AppKit fullscreen capture overlay for macOS:
/// - Freezes the active screen via `/usr/sbin/screencapture -x` (works on macOS 13–15+ Retina).
/// - Dimmed 4-mask backdrop around the clear selection box with accent border.
/// - Hold Shift while dragging to move the selection box.
/// - Floating centered frosted top toolbar (Single line, Table, Copy all, New area, Close).
/// - In-place interactive word highlight boxes after OCR (click, drag, Cmd+C, Return, double-click).
final class OverlayWindowController: NSWindowController {
    private let screen: NSScreen
    private let screenshotImage: NSImage
    private let screenshotPath: String
    private let ocrClient: OcrClient
    private let onClosed: () -> Void
    private var overlayView: OverlayCanvasView!

    init?(screen: NSScreen, ocrClient: OcrClient, onClosed: @escaping () -> Void) {
        self.screen = screen
        self.ocrClient = ocrClient
        self.onClosed = onClosed

        let tmpPath = NSTemporaryDirectory() + "screenlens-\(UUID().uuidString).png"
        guard OverlayWindowController.captureScreen(screen: screen, to: tmpPath),
              let img = NSImage(contentsOfFile: tmpPath) else {
            return nil
        }
        self.screenshotPath = tmpPath
        self.screenshotImage = img

        let panel = OverlayPanel(
            contentRect: screen.frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false,
            screen: screen
        )
        panel.level = .screenSaver
        panel.isOpaque = true
        panel.hasShadow = false
        panel.backgroundColor = .black
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.acceptsMouseMovedEvents = true

        super.init(window: panel)

        self.overlayView = OverlayCanvasView(
            frame: NSRect(origin: .zero, size: screen.frame.size),
            image: img,
            imagePath: tmpPath,
            ocrClient: ocrClient,
            onRequestClose: { [weak self] in self?.dismiss() }
        )
        panel.contentView = overlayView
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func present() {
        guard let panel = window else { return }
        panel.setFrame(screen.frame, display: true)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(overlayView)
        NSCursor.crosshair.push()
    }

    func dismiss() {
        NSCursor.pop()
        window?.orderOut(nil)
        try? FileManager.default.removeItem(atPath: screenshotPath)
        onClosed()
    }

    private static func captureScreen(screen: NSScreen, to path: String) -> Bool {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        let f = screen.frame
        // Capture exact display rectangle in global coordinates silently (-x).
        let mainHeight = NSScreen.screens.first?.frame.height ?? f.height
        let cgY = mainHeight - (f.origin.y + f.size.height)
        let rectArg = "\(Int(f.origin.x)),\(Int(cgY)),\(Int(f.size.width)),\(Int(f.size.height))"
        proc.arguments = ["-x", "-t", "png", "-R", rectArg, path]
        do {
            try proc.run()
            proc.waitUntilExit()
            return proc.terminationStatus == 0 && FileManager.default.fileExists(atPath: path)
        } catch {
            return false
        }
    }
}

private final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

private struct WordEntry {
    let text: String
    let lineIndex: Int
    let blockId: Int
    let rect: CGRect // top-left (flipped) view coordinates
}

private final class OverlayCanvasView: NSView {
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    private let image: NSImage
    private let imagePath: String
    private let ocrClient: OcrClient
    private let onRequestClose: () -> Void

    private var mode: String = "default"
    private var selection: CGRect?
    private var draggingRegion = false
    private var dragStart: CGPoint = .zero
    private var lastDragPoint: CGPoint = .zero

    private var ocrFullText: String = ""
    private var words: [WordEntry] = []
    private var selectedIndices: Set<Int> = []
    private var hoveredIndex: Int?
    private var selectingWords = false
    private var wordAnchorIndex: Int = -1
    private var requestSeq = 0

    // Floating frosted toolbar & action bar
    private let toolbarEffect = NSVisualEffectView()
    private var singleLineBtn: NSButton!
    private var tableBtn: NSButton!
    private var copyAllToolbarBtn: NSButton!

    private let actionEffect = NSVisualEffectView()
    private let statusLabel = NSTextField(labelWithString: "")
    private var copyPrimaryBtn: NSButton!
    private var copyAllActionBtn: NSButton!
    private var reselectActionBtn: NSButton!

    init(frame: NSRect, image: NSImage, imagePath: String, ocrClient: OcrClient, onRequestClose: @escaping () -> Void) {
        self.image = image
        self.imagePath = imagePath
        self.ocrClient = ocrClient
        self.onRequestClose = onRequestClose
        super.init(frame: frame)
        setupToolbar()
        setupActionBar()
        let tracking = NSTrackingArea(
            rect: bounds,
            options: [.mouseMoved, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(tracking)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupToolbar() {
        toolbarEffect.material = .hudWindow
        toolbarEffect.blendingMode = .withinWindow
        toolbarEffect.state = .active
        toolbarEffect.wantsLayer = true
        toolbarEffect.layer?.cornerRadius = 12
        toolbarEffect.layer?.borderWidth = 1
        toolbarEffect.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor

        let stack = NSStackView()
        stack.orientation = .horizontal
        stack.spacing = 6
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 10, bottom: 6, right: 10)

        singleLineBtn = makeToolbarButton("Single line", toggle: true, action: #selector(toggleSingleLine))
        tableBtn = makeToolbarButton("Table", toggle: true, action: #selector(toggleTable))
        copyAllToolbarBtn = makeToolbarButton("Copy all", toggle: false, action: #selector(copyAllClicked))
        copyAllToolbarBtn.isEnabled = false
        let newAreaBtn = makeToolbarButton("New area", toggle: false, action: #selector(resetSelection))
        let closeBtn = makeToolbarButton("Close", toggle: false, action: #selector(closeClicked))

        [singleLineBtn, tableBtn, copyAllToolbarBtn, newAreaBtn, closeBtn].forEach { stack.addArrangedSubview($0!) }

        toolbarEffect.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: toolbarEffect.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: toolbarEffect.trailingAnchor),
            stack.topAnchor.constraint(equalTo: toolbarEffect.topAnchor),
            stack.bottomAnchor.constraint(equalTo: toolbarEffect.bottomAnchor),
        ])

        addSubview(toolbarEffect)
        toolbarEffect.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            toolbarEffect.centerXAnchor.constraint(equalTo: centerXAnchor),
            toolbarEffect.topAnchor.constraint(equalTo: topAnchor, constant: 24),
        ])
    }

    private func setupActionBar() {
        actionEffect.material = .hudWindow
        actionEffect.blendingMode = .withinWindow
        actionEffect.state = .active
        actionEffect.wantsLayer = true
        actionEffect.layer?.cornerRadius = 10
        actionEffect.layer?.borderWidth = 1
        actionEffect.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor
        actionEffect.isHidden = true

        statusLabel.textColor = .white
        statusLabel.font = .systemFont(ofSize: 12)

        copyPrimaryBtn = NSButton(title: "Copy All (↵)", target: self, action: #selector(copySelectedOrAll))
        copyPrimaryBtn.bezelStyle = .rounded
        copyPrimaryBtn.keyEquivalent = "\r"

        copyAllActionBtn = NSButton(title: "Copy All", target: self, action: #selector(copyAllClicked))
        copyAllActionBtn.bezelStyle = .rounded

        reselectActionBtn = NSButton(title: "Re-select", target: self, action: #selector(resetSelection))
        reselectActionBtn.bezelStyle = .rounded

        let stack = NSStackView(views: [statusLabel, copyPrimaryBtn, copyAllActionBtn, reselectActionBtn])
        stack.orientation = .horizontal
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 10, bottom: 6, right: 10)

        actionEffect.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: actionEffect.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: actionEffect.trailingAnchor),
            stack.topAnchor.constraint(equalTo: actionEffect.topAnchor),
            stack.bottomAnchor.constraint(equalTo: actionEffect.bottomAnchor),
        ])
        addSubview(actionEffect)
    }

    private func makeToolbarButton(_ title: String, toggle: Bool, action: Selector) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.bezelStyle = .rounded
        btn.setButtonType(toggle ? .pushOnPushOff : .momentaryPushIn)
        btn.font = .systemFont(ofSize: 13, weight: .medium)
        return btn
    }

    private func positionActionBar() {
        guard let sel = selection else {
            actionEffect.isHidden = true
            return
        }
        actionEffect.layoutSubtreeIfNeeded()
        let size = actionEffect.fittingSize
        let margin: CGFloat = 12
        var x = sel.midX - size.width / 2
        x = max(margin, min(bounds.width - size.width - margin, x))
        var y = sel.maxY + margin
        if y + size.height + margin > bounds.height {
            y = max(margin, sel.minY - size.height - margin)
        }
        actionEffect.frame = CGRect(x: round(x), y: round(y), width: size.width, height: size.height)
    }

    // MARK: - Drawing

    override func draw(_ dirtyRect: NSRect) {
        image.draw(in: bounds)

        let dimColor = NSColor.black.withAlphaComponent(0.42)
        dimColor.setFill()

        guard let sel = selection, sel.width > 0, sel.height > 0 else {
            bounds.fill()
            return
        }

        // 4-mask dim around the clear selection area
        CGRect(x: 0, y: 0, width: bounds.width, height: sel.minY).fill()
        CGRect(x: 0, y: sel.maxY, width: bounds.width, height: bounds.height - sel.maxY).fill()
        CGRect(x: 0, y: sel.minY, width: sel.minX, height: sel.height).fill()
        CGRect(x: sel.maxX, y: sel.minY, width: bounds.width - sel.maxX, height: sel.height).fill()

        // Selection border
        let border = NSBezierPath(roundedRect: sel.insetBy(dx: -1, dy: -1), xRadius: 3, yRadius: 3)
        border.lineWidth = 2
        NSColor.controlAccentColor.setStroke()
        border.stroke()

        // Word highlight boxes
        for (idx, entry) in words.enumerated() {
            let boxRect = entry.rect.insetBy(dx: -2, dy: -2)
            let path = NSBezierPath(roundedRect: boxRect, xRadius: 3, yRadius: 3)
            if selectedIndices.contains(idx) {
                NSColor.controlAccentColor.withAlphaComponent(0.42).setFill()
                NSColor.controlAccentColor.setStroke()
            } else if hoveredIndex == idx {
                NSColor.controlAccentColor.withAlphaComponent(0.24).setFill()
                NSColor.controlAccentColor.withAlphaComponent(0.8).setStroke()
            } else {
                NSColor.white.withAlphaComponent(0.12).setFill()
                NSColor.white.withAlphaComponent(0.32).setStroke()
            }
            path.fill()
            path.lineWidth = 1
            path.stroke()
        }
    }

    // MARK: - Pointer & Keyboard Interaction

    private func wordIndex(at point: CGPoint) -> Int? {
        for (i, entry) in words.enumerated() {
            if entry.rect.insetBy(dx: -2, dy: -2).contains(point) {
                return i
            }
        }
        return nil
    }

    private func nearestWordIndex(to point: CGPoint) -> Int? {
        guard !words.isEmpty else { return nil }
        if let direct = wordIndex(at: point) { return direct }
        var bestIdx = 0
        var bestDist = CGFloat.greatestFiniteMagnitude
        for (i, entry) in words.enumerated() {
            let dx = point.x - entry.rect.midX
            let dy = point.y - entry.rect.midY
            let dist = hypot(dx, dy)
            if dist < bestDist {
                bestDist = dist
                bestIdx = i
            }
        }
        return bestIdx
    }

    override func mouseMoved(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let nextHover = wordIndex(at: p)
        if nextHover != hoveredIndex {
            hoveredIndex = nextHover
            needsDisplay = true
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onRequestClose()
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)

        if let idx = wordIndex(at: p) {
            if event.clickCount >= 2 {
                selectedIndices = [idx]
                updateSelectionUi()
                copyText(forceAll: false)
                return
            }
            if event.modifierFlags.contains(.command) {
                if selectedIndices.contains(idx) {
                    selectedIndices.remove(idx)
                } else {
                    selectedIndices.insert(idx)
                }
                wordAnchorIndex = idx
                updateSelectionUi()
                needsDisplay = true
                return
            }
            if event.modifierFlags.contains(.shift), wordAnchorIndex >= 0 {
                selectWordRange(wordAnchorIndex, idx)
                return
            }
            selectingWords = true
            wordAnchorIndex = idx
            selectWordRange(idx, idx)
            return
        }

        // Start a new region drag
        words.removeAll()
        selectedIndices.removeAll()
        ocrFullText = ""
        copyAllToolbarBtn.isEnabled = false
        actionEffect.isHidden = true

        draggingRegion = true
        dragStart = p
        lastDragPoint = p
        selection = CGRect(origin: p, size: .zero)
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)

        if selectingWords, wordAnchorIndex >= 0, let idx = nearestWordIndex(to: p) {
            selectWordRange(wordAnchorIndex, idx)
            return
        }

        guard draggingRegion else { return }

        if event.modifierFlags.contains(.shift), var sel = selection {
            let dx = p.x - lastDragPoint.x
            let dy = p.y - lastDragPoint.y
            dragStart.x += dx
            dragStart.y += dy
            sel.origin.x = max(0, min(bounds.width - sel.width, sel.origin.x + dx))
            sel.origin.y = max(0, min(bounds.height - sel.height, sel.origin.y + dy))
            selection = sel
        } else {
            selection = CGRect(
                x: min(dragStart.x, p.x),
                y: min(dragStart.y, p.y),
                width: abs(p.x - dragStart.x),
                height: abs(p.y - dragStart.y)
            )
        }
        lastDragPoint = p
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        if selectingWords {
            selectingWords = false
            return
        }
        guard draggingRegion else { return }
        draggingRegion = false

        guard let sel = selection, sel.width >= 10, sel.height >= 10 else {
            resetSelection()
            return
        }
        runOcr(on: sel)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onRequestClose()
            return
        }
        if event.keyCode == 36 || event.keyCode == 76 { // Return / Enter
            copyText(forceAll: false)
            return
        }
        if event.modifierFlags.contains(.command) {
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "c":
                copyText(forceAll: false)
                return
            case "a":
                if !words.isEmpty {
                    selectWordRange(0, words.count - 1)
                }
                return
            default:
                break
            }
        }
    }

    // MARK: - OCR & Selection Helpers

    private func runOcr(on rect: CGRect) {
        requestSeq += 1
        let seq = requestSeq
        words.removeAll()
        selectedIndices.removeAll()
        showStatus("Extracting text…", allowReselect: false)

        ocrClient.ocrRegion(
            imagePath: imagePath,
            crop: rect,
            stageSize: bounds.size,
            mode: mode
        ) { [weak self] result in
            guard let self, seq == self.requestSeq else { return }
            switch result {
            case .success(let resp):
                self.ocrFullText = resp.text ?? ""
                var parsed: [WordEntry] = []
                for (lineIdx, line) in (resp.lines ?? []).enumerated() {
                    for wd in line.words {
                        let bb = wd.bbox
                        if bb.width > 0 && bb.height > 0 {
                            parsed.append(WordEntry(
                                text: wd.text,
                                lineIndex: lineIdx,
                                blockId: line.block_id,
                                rect: CGRect(x: bb.x, y: bb.y, width: bb.width, height: bb.height)
                            ))
                        }
                    }
                }
                self.words = parsed
                self.updateSelectionUi()
                self.needsDisplay = true
            case .failure(let err):
                self.showStatus("OCR error: \(err.localizedDescription)", allowReselect: true)
            }
        }
    }

    private func selectWordRange(_ startIdx: Int, _ endIdx: Int) {
        let lo = min(startIdx, endIdx)
        let hi = max(startIdx, endIdx)
        selectedIndices = Set(lo...hi)
        updateSelectionUi()
        needsDisplay = true
    }

    private func showStatus(_ message: String, allowReselect: Bool) {
        statusLabel.stringValue = message
        copyPrimaryBtn.isHidden = true
        copyAllActionBtn.isHidden = true
        reselectActionBtn.isHidden = !allowReselect
        actionEffect.isHidden = false
        positionActionBar()
    }

    private func updateSelectionUi() {
        let total = words.count
        let selCount = selectedIndices.count
        if total == 0 {
            showStatus("No text detected in this area", allowReselect: true)
            copyAllToolbarBtn.isEnabled = false
            return
        }
        copyAllToolbarBtn.isEnabled = true
        if selCount > 0 {
            statusLabel.stringValue = "\(selCount) of \(total) words selected"
            copyPrimaryBtn.title = "Copy Selected (⌘C)"
            copyPrimaryBtn.isHidden = false
            copyAllActionBtn.isHidden = selCount >= total
        } else {
            statusLabel.stringValue = "\(total) words — click or drag to select"
            copyPrimaryBtn.title = "Copy All (↵)"
            copyPrimaryBtn.isHidden = false
            copyAllActionBtn.isHidden = true
        }
        reselectActionBtn.isHidden = false
        actionEffect.isHidden = false
        positionActionBar()
    }

    private func assembleSelectedText() -> String {
        if selectedIndices.isEmpty { return ocrFullText }
        let sorted = selectedIndices.sorted()
        var byLine: [(lineIdx: Int, blockId: Int, words: [String])] = []
        for idx in sorted {
            let entry = words[idx]
            if let lastIdx = byLine.indices.last, byLine[lastIdx].lineIdx == entry.lineIndex {
                byLine[lastIdx].words.append(entry.text)
            } else {
                byLine.append((entry.lineIndex, entry.blockId, [entry.text]))
            }
        }
        var lines: [String] = []
        var prevBlock: Int?
        for group in byLine {
            if mode == "default", let prev = prevBlock, group.blockId != prev {
                lines.append("")
            }
            lines.append(group.words.joined(separator: " "))
            prevBlock = group.blockId
        }
        if mode == "single_line" { return lines.filter { !$0.isEmpty }.joined(separator: " ") }
        if mode == "table" { return lines.filter { !$0.isEmpty }.joined(separator: "\t") }
        return lines.joined(separator: "\n")
    }

    private func copyText(forceAll: Bool) {
        let text = forceAll ? ocrFullText : assembleSelectedText()
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        onRequestClose()
    }

    // MARK: - Actions

    @objc private func toggleSingleLine() {
        mode = (singleLineBtn.state == .on) ? "single_line" : "default"
        tableBtn.state = .off
        if let sel = selection, !words.isEmpty { runOcr(on: sel) }
    }

    @objc private func toggleTable() {
        mode = (tableBtn.state == .on) ? "table" : "default"
        singleLineBtn.state = .off
        if let sel = selection, !words.isEmpty { runOcr(on: sel) }
    }

    @objc private func copySelectedOrAll() { copyText(forceAll: false) }
    @objc private func copyAllClicked() { copyText(forceAll: true) }
    @objc private func closeClicked() { onRequestClose() }

    @objc private func resetSelection() {
        requestSeq += 1
        selection = nil
        words.removeAll()
        selectedIndices.removeAll()
        ocrFullText = ""
        copyAllToolbarBtn.isEnabled = false
        actionEffect.isHidden = true
        needsDisplay = true
    }
}
