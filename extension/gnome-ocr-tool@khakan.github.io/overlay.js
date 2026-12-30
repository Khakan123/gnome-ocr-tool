import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MIN_SELECTION_SIZE = 10;

function keyControllerHasModifier(ctrl, mask) {
    try {
        const state = ctrl.get_state();
        if (Array.isArray(state))
            return state.slice(1).some(v => (v & mask) !== 0);
        return (state & mask) !== 0;
    } catch (_e) {
        return false;
    }
}

/**
 * PowerToys Text Extractor-style fullscreen overlay for GNOME Shell 49–51:
 * - Freezes the screen with Shell.Screenshot.screenshot_stage_to_content().
 * - Dimmed 4-mask backdrop around the clear selection box.
 * - Floating top-center toolbar (Single line, Table, Copy all, New area, Close).
 * - Hold Shift while dragging to move the selection box.
 * - After releasing the mouse, crops the frozen texture via composite_to_stream,
 *   runs Chrome ScreenAI OCR, and renders interactive word boxes in-place so you
 *   can click/drag to select specific words and copy (Ctrl+C, Enter, double-click).
 */
export class OcrOverlay {
    constructor({ ocrClient, settings, onClosed }) {
        this._ocrClient = ocrClient;
        this._settings = settings;
        this._onClosed = onClosed;

        this._isOpen = false;
        this._modalGrab = null;
        this._stageTexture = null;
        this._stageScale = 1;
        this._tempFiles = [];

        this._mode = this._settings.get_string('default-mode') || 'default';
        this._shiftHeld = false;
        this._ctrlHeld = false;
        this._draggingRegion = false;
        this._startX = 0;
        this._startY = 0;
        this._selection = null; // { x, y, width, height }

        this._ocrResult = null;
        this._wordEntries = []; // [{ word, lineIndex, blockId, bbox, actor }]
        this._selectedIndices = new Set();
        this._selectingWords = false;
        this._wordAnchorIndex = -1;
        this._lastWordClickIdx = -1;
        this._lastWordClickTime = 0;
        this._requestSeq = 0;
    }

    async open() {
        if (this._isOpen)
            return;
        this._isOpen = true;

        let stageContent = null;
        let scale = 1;
        try {
            const screenshot = new Shell.Screenshot();
            [stageContent, scale] = await screenshot.screenshot_stage_to_content();
            this._stageTexture = stageContent.get_texture();
            this._stageScale = scale || 1;
        } catch (err) {
            this._isOpen = false;
            console.error(`[gnome-ocr-tool] Screen capture failed: ${err.message}`);
            Main.notify('GNOME OCR Tool', `Screen capture failed: ${err.message}`);
            this._onClosed?.();
            return;
        }

        this._buildUi(stageContent);
    }

    async _writeSelectionPng(rect) {
        const texW = this._stageTexture.get_width();
        const texH = this._stageTexture.get_height();
        const scale = this._stageScale;

        const px = Math.max(0, Math.min(texW - 1, Math.round(rect.x * scale)));
        const py = Math.max(0, Math.min(texH - 1, Math.round(rect.y * scale)));
        const pw = Math.max(1, Math.min(texW - px, Math.round(rect.width * scale)));
        const ph = Math.max(1, Math.min(texH - py, Math.round(rect.height * scale)));

        const tmpPath = GLib.build_filenamev([
            GLib.get_tmp_dir(),
            `gnome-ocr-tool-${GLib.get_monotonic_time()}.png`,
        ]);
        const file = Gio.File.new_for_path(tmpPath);
        const stream = file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null);

        try {
            await Shell.Screenshot.composite_to_stream(
                this._stageTexture,
                px,
                py,
                pw,
                ph,
                scale,
                null,
                0,
                0,
                1,
                stream
            );
            stream.close(null);
            this._tempFiles.push(tmpPath);
            return tmpPath;
        } catch (err) {
            try {
                stream.close(null);
            } catch (_e) {
                // Ignore
            }
            throw err;
        }
    }

    _buildUi(stageContent) {
        const stageW = global.stage.width;
        const stageH = global.stage.height;

        this._container = new St.Widget({
            name: 'gnome-ocr-overlay',
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            layout_manager: new Clutter.FixedLayout(),
        });

        // Frozen screenshot backdrop
        this._backdrop = new St.Widget({
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            reactive: false,
            content: stageContent,
        });
        this._container.add_child(this._backdrop);

        // 4-mask dimming rectangles (PowerToys OverlayPage.xaml style)
        this._topMask = new St.Widget({ style_class: 'ocr-mask', reactive: false });
        this._bottomMask = new St.Widget({ style_class: 'ocr-mask', reactive: false });
        this._leftMask = new St.Widget({ style_class: 'ocr-mask', reactive: false });
        this._rightMask = new St.Widget({ style_class: 'ocr-mask', reactive: false });
        for (const mask of [this._topMask, this._bottomMask, this._leftMask, this._rightMask])
            this._container.add_child(mask);

        // Selection border
        this._selectionBorder = new St.Widget({
            style_class: 'ocr-selection-border',
            reactive: false,
            visible: false,
        });
        this._container.add_child(this._selectionBorder);

        // Interactive canvas for drawing the region using Clutter.PanGesture
        this._canvas = new St.Widget({
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            reactive: true,
        });

        const panGesture = new Clutter.PanGesture({
            required_button: Clutter.BUTTON_PRIMARY,
            begin_threshold: 2,
        });
        panGesture.connect('recognize', g => this._onPanRecognize(g));
        panGesture.connect('pan-update', g => this._onPanUpdate(g));
        panGesture.connect('end', () => this._onPanEnd());
        panGesture.connect('cancel', () => {
            this._draggingRegion = false;
        });
        this._canvas.add_action(panGesture);

        // Right-click anywhere on canvas cancels/closes like PowerToys
        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
        });
        rightClick.connect('recognize', () => this.close());
        this._canvas.add_action(rightClick);

        this._container.add_child(this._canvas);

        // Layer holding interactive word boxes after OCR completes
        this._wordsLayer = new St.Widget({
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._container.add_child(this._wordsLayer);

        // Floating top-center PowerToys-style toolbar
        this._buildToolbar();

        // Floating action bar anchored near the selection box
        this._buildActionBar();

        // Keyboard handling via Clutter.KeyController (GNOME 50/51)
        const keyController = new Clutter.KeyController();
        keyController.connect('key-press', ctrl => this._onKeyPress(ctrl));
        keyController.connect('key-release', ctrl => this._onKeyRelease(ctrl));
        keyController.connect('modifier-change', ctrl => this._syncModifiers(ctrl));
        this._container.add_action(keyController);

        this._resetMasksToFullDim();

        Main.layoutManager.addTopChrome(this._container);
        this._modalGrab = Main.pushModal(this._container, {
            actionMode: Shell.ActionMode.POPUP,
        });
        global.stage.set_key_focus(this._container);
        this._setCursor(Clutter.CursorType.CROSSHAIR);
    }

    _buildToolbar() {
        this._toolbar = new St.BoxLayout({
            style_class: 'ocr-toolbar',
            reactive: true,
        });

        this._singleLineBtn = this._makeToolbarButton(
            'view-list-symbolic',
            'Single line',
            true,
            () => this._toggleMode('single_line')
        );
        this._tableBtn = this._makeToolbarButton(
            'view-grid-symbolic',
            'Table',
            true,
            () => this._toggleMode('table')
        );
        this._copyAllToolbarBtn = this._makeToolbarButton(
            'edit-copy-symbolic',
            'Copy all',
            false,
            () => this._copyText(true)
        );
        this._copyAllToolbarBtn.reactive = false;
        this._copyAllToolbarBtn.opacity = 110;

        this._reselectToolbarBtn = this._makeToolbarButton(
            'view-refresh-symbolic',
            'New area',
            false,
            () => this._resetSelection()
        );
        this._closeBtn = this._makeToolbarButton(
            'window-close-symbolic',
            'Close',
            false,
            () => this.close()
        );

        for (const btn of [
            this._singleLineBtn,
            this._tableBtn,
            this._copyAllToolbarBtn,
            this._reselectToolbarBtn,
            this._closeBtn,
        ]) {
            this._toolbar.add_child(btn);
        }

        this._syncModeButtons();

        const monitor = Main.layoutManager.primaryMonitor;
        this._toolbarWrapper = new St.Bin({
            x: monitor.x,
            y: monitor.y + 18,
            width: monitor.width,
            x_align: Clutter.ActorAlign.CENTER,
            reactive: false,
            child: this._toolbar,
        });
        this._container.add_child(this._toolbarWrapper);
    }

    _makeToolbarButton(iconName, labelText, toggleMode, onClick) {
        const box = new St.BoxLayout({ style_class: 'ocr-toolbar-btn-content' });
        box.add_child(new St.Icon({ icon_name: iconName, icon_size: 16 }));
        box.add_child(new St.Label({ text: labelText, y_align: Clutter.ActorAlign.CENTER }));

        const btn = new St.Button({
            style_class: 'ocr-toolbar-btn',
            child: box,
            toggle_mode: toggleMode,
            reactive: true,
            can_focus: true,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _buildActionBar() {
        this._actionBar = new St.BoxLayout({
            style_class: 'ocr-action-bar',
            reactive: true,
            visible: false,
        });

        this._statusLabel = new St.Label({
            style_class: 'ocr-status-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._actionBar.add_child(this._statusLabel);

        this._copyBtn = new St.Button({
            style_class: 'ocr-primary-btn',
            label: 'Copy All',
            reactive: true,
            can_focus: true,
            visible: false,
        });
        this._copyBtn.connect('clicked', () => this._copyText(false));
        this._actionBar.add_child(this._copyBtn);

        this._copyAllBtn = new St.Button({
            style_class: 'ocr-secondary-btn',
            label: 'Copy All',
            reactive: true,
            can_focus: true,
            visible: false,
        });
        this._copyAllBtn.connect('clicked', () => this._copyText(true));
        this._actionBar.add_child(this._copyAllBtn);

        this._reselectBtn = new St.Button({
            style_class: 'ocr-secondary-btn',
            label: 'Re-select',
            reactive: true,
            can_focus: true,
            visible: false,
        });
        this._reselectBtn.connect('clicked', () => this._resetSelection());
        this._actionBar.add_child(this._reselectBtn);

        this._container.add_child(this._actionBar);
    }

    _positionActionBar() {
        if (!this._selection)
            return;

        this._actionBar.ensure_style();
        const [, natW] = this._actionBar.get_preferred_width(-1);
        const [, natH] = this._actionBar.get_preferred_height(-1);
        const stageW = global.stage.width;
        const stageH = global.stage.height;

        const margin = 12;
        let x = Math.round(this._selection.x + (this._selection.width - natW) / 2);
        x = Math.max(margin, Math.min(stageW - natW - margin, x));

        let y = Math.round(this._selection.y + this._selection.height + margin);
        if (y + natH + margin > stageH)
            y = Math.max(margin, Math.round(this._selection.y - natH - margin));

        this._actionBar.set_position(x, y);
    }

    _syncModeButtons() {
        this._singleLineBtn.set_checked(this._mode === 'single_line');
        this._tableBtn.set_checked(this._mode === 'table');
    }

    _toggleMode(targetMode) {
        this._mode = this._mode === targetMode ? 'default' : targetMode;
        this._syncModeButtons();
        if (this._selection && this._ocrResult)
            this._runOcrOnSelection();
    }

    _resetMasksToFullDim() {
        const w = global.stage.width;
        const h = global.stage.height;
        this._topMask.set_position(0, 0);
        this._topMask.set_size(w, h);
        this._bottomMask.set_size(0, 0);
        this._leftMask.set_size(0, 0);
        this._rightMask.set_size(0, 0);
        this._selectionBorder.visible = false;
    }

    _updateMasksForRect(rect) {
        const stageW = global.stage.width;
        const stageH = global.stage.height;
        const x = Math.max(0, Math.round(rect.x));
        const y = Math.max(0, Math.round(rect.y));
        const w = Math.max(0, Math.min(stageW - x, Math.round(rect.width)));
        const h = Math.max(0, Math.min(stageH - y, Math.round(rect.height)));

        this._topMask.set_position(0, 0);
        this._topMask.set_size(stageW, y);

        this._bottomMask.set_position(0, y + h);
        this._bottomMask.set_size(stageW, Math.max(0, stageH - (y + h)));

        this._leftMask.set_position(0, y);
        this._leftMask.set_size(x, h);

        this._rightMask.set_position(x + w, y);
        this._rightMask.set_size(Math.max(0, stageW - (x + w)), h);

        this._selectionBorder.set_position(Math.max(0, x - 2), Math.max(0, y - 2));
        this._selectionBorder.set_size(w + 4, h + 4);
        this._selectionBorder.visible = w > 0 && h > 0;
    }

    _resetSelection() {
        this._requestSeq++;
        this._selection = null;
        this._ocrResult = null;
        this._clearWordBoxes();
        this._actionBar.visible = false;
        this._copyAllToolbarBtn.reactive = false;
        this._copyAllToolbarBtn.opacity = 110;
        this._resetMasksToFullDim();
        this._setCursor(Clutter.CursorType.CROSSHAIR);
    }

    _clearWordBoxes() {
        this._wordsLayer.destroy_all_children();
        this._wordEntries = [];
        this._selectedIndices.clear();
        this._selectingWords = false;
        this._wordAnchorIndex = -1;
    }

    // -----------------------------------------------------------------------
    // Region drawing via Clutter.PanGesture (with Shift-repositioning)
    // -----------------------------------------------------------------------

    _onPanRecognize(gesture) {
        const origin = gesture.get_begin_centroid_abs();
        const delta = gesture.get_accumulated_delta_abs();
        const curX = origin.x + delta.get_x();
        const curY = origin.y + delta.get_y();

        this._clearWordBoxes();
        this._ocrResult = null;
        this._actionBar.visible = false;
        this._copyAllToolbarBtn.reactive = false;
        this._copyAllToolbarBtn.opacity = 110;

        this._draggingRegion = true;
        this._startX = origin.x;
        this._startY = origin.y;
        this._selection = {
            x: Math.min(origin.x, curX),
            y: Math.min(origin.y, curY),
            width: Math.abs(curX - origin.x),
            height: Math.abs(curY - origin.y),
        };
        this._updateMasksForRect(this._selection);
        this._setCursor(Clutter.CursorType.CROSSHAIR);
    }

    _onPanUpdate(gesture) {
        if (!this._draggingRegion)
            return;

        if (this._shiftHeld && this._selection) {
            const step = gesture.get_delta_abs();
            const dx = step.get_x();
            const dy = step.get_y();
            this._startX += dx;
            this._startY += dy;
            this._selection.x = Math.max(
                0,
                Math.min(global.stage.width - this._selection.width, this._selection.x + dx)
            );
            this._selection.y = Math.max(
                0,
                Math.min(global.stage.height - this._selection.height, this._selection.y + dy)
            );
        } else {
            const origin = gesture.get_begin_centroid_abs();
            const acc = gesture.get_accumulated_delta_abs();
            const curX = origin.x + acc.get_x();
            const curY = origin.y + acc.get_y();
            this._selection = {
                x: Math.min(this._startX, curX),
                y: Math.min(this._startY, curY),
                width: Math.abs(curX - this._startX),
                height: Math.abs(curY - this._startY),
            };
        }

        this._updateMasksForRect(this._selection);
    }

    _onPanEnd() {
        if (!this._draggingRegion)
            return;
        this._draggingRegion = false;

        if (
            !this._selection ||
            this._selection.width < MIN_SELECTION_SIZE ||
            this._selection.height < MIN_SELECTION_SIZE
        ) {
            this._resetSelection();
            return;
        }

        this._runOcrOnSelection();
    }

    // -----------------------------------------------------------------------
    // OCR execution & in-place word highlight rendering
    // -----------------------------------------------------------------------

    async _runOcrOnSelection() {
        const seq = ++this._requestSeq;
        const rect = { ...this._selection };
        this._clearWordBoxes();
        this._showStatus('Extracting text…', false);

        try {
            const cropPath = await this._writeSelectionPng(rect);
            if (!this._isOpen || seq !== this._requestSeq)
                return;

            const resp = await this._ocrClient.ocrRegion({
                imagePath: cropPath,
                crop: null,
                stageSize: {
                    width: rect.width,
                    height: rect.height,
                },
                mode: this._mode,
            });

            if (!this._isOpen || seq !== this._requestSeq)
                return;

            // Offset crop-relative stage coordinates back to full-stage coordinates.
            for (const line of resp.lines || []) {
                if (line.bbox) {
                    line.bbox.x += rect.x;
                    line.bbox.y += rect.y;
                }
                for (const word of line.words || []) {
                    if (word.bbox) {
                        word.bbox.x += rect.x;
                        word.bbox.y += rect.y;
                    }
                }
            }

            this._ocrResult = resp;
            this._renderWordBoxes(resp.lines || []);
            this._updateSelectionUi();
            this._setCursor(Clutter.CursorType.DEFAULT);
        } catch (err) {
            if (!this._isOpen || seq !== this._requestSeq)
                return;
            console.error(`[gnome-ocr-tool] OCR failed: ${err.message}`);
            this._showStatus(`OCR error: ${err.message}`, true);
        }
    }

    _renderWordBoxes(lines) {
        this._clearWordBoxes();

        lines.forEach((line, lineIndex) => {
            const words = line.words || [];
            words.forEach(word => {
                const bb = word.bbox;
                if (!bb || bb.width <= 0 || bb.height <= 0)
                    return;

                const idx = this._wordEntries.length;
                const pad = 2;
                const actor = new St.Widget({
                    style_class: 'ocr-word-box',
                    reactive: true,
                    x: Math.round(bb.x - pad),
                    y: Math.round(bb.y - pad),
                    width: Math.max(6, Math.round(bb.width + pad * 2)),
                    height: Math.max(8, Math.round(bb.height + pad * 2)),
                });

                // Hover highlight via MotionController
                const motion = new Clutter.MotionController();
                motion.connect('enter', () => {
                    actor.add_style_pseudo_class('hover');
                });
                motion.connect('leave', () => {
                    actor.remove_style_pseudo_class('hover');
                });
                actor.add_action(motion);

                // Single click to select (Ctrl+click to toggle, double-click to copy word)
                const click = new Clutter.ClickGesture({
                    required_button: Clutter.BUTTON_PRIMARY,
                });
                click.connect('recognize', () => this._onWordClick(idx));
                actor.add_action(click);

                // Drag across words to select a range
                const wordPan = new Clutter.PanGesture({
                    required_button: Clutter.BUTTON_PRIMARY,
                    begin_threshold: 2,
                });
                wordPan.connect('recognize', () => {
                    this._selectingWords = true;
                    this._wordAnchorIndex = idx;
                    this._selectWordRange(idx, idx);
                });
                wordPan.connect('pan-update', g => {
                    const origin = g.get_begin_centroid_abs();
                    const acc = g.get_accumulated_delta_abs();
                    this._updateWordRangeAtPoint(origin.x + acc.get_x(), origin.y + acc.get_y());
                });
                wordPan.connect('end', () => {
                    this._selectingWords = false;
                });
                actor.add_action(wordPan);

                this._wordsLayer.add_child(actor);
                this._wordEntries.push({
                    word,
                    lineIndex,
                    blockId: line.block_id ?? 0,
                    bbox: bb,
                    actor,
                });
            });
        });
    }

    _onWordClick(idx) {
        const now = GLib.get_monotonic_time();
        if (idx === this._lastWordClickIdx && (now - this._lastWordClickTime) < 400_000) {
            this._lastWordClickIdx = -1;
            this._lastWordClickTime = 0;
            this._selectedIndices.clear();
            this._selectedIndices.add(idx);
            this._refreshWordStyles();
            this._copyText(false);
            return;
        }
        this._lastWordClickIdx = idx;
        this._lastWordClickTime = now;

        if (this._ctrlHeld) {
            if (this._selectedIndices.has(idx))
                this._selectedIndices.delete(idx);
            else
                this._selectedIndices.add(idx);
            this._wordAnchorIndex = idx;
            this._refreshWordStyles();
            this._updateSelectionUi();
            return;
        }

        if (this._shiftHeld && this._wordAnchorIndex >= 0) {
            this._selectWordRange(this._wordAnchorIndex, idx);
            return;
        }

        this._wordAnchorIndex = idx;
        this._selectWordRange(idx, idx);
    }

    _selectWordRange(startIdx, endIdx) {
        if (startIdx < 0 || endIdx < 0)
            return;
        const lo = Math.min(startIdx, endIdx);
        const hi = Math.max(startIdx, endIdx);
        this._selectedIndices.clear();
        for (let i = lo; i <= hi; i++)
            this._selectedIndices.add(i);
        this._refreshWordStyles();
        this._updateSelectionUi();
    }

    _updateWordRangeAtPoint(x, y) {
        if (this._wordAnchorIndex < 0 || this._wordEntries.length === 0)
            return;

        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < this._wordEntries.length; i++) {
            const bb = this._wordEntries[i].bbox;
            if (x >= bb.x && x <= bb.x + bb.width && y >= bb.y && y <= bb.y + bb.height) {
                bestIdx = i;
                break;
            }
            const cx = bb.x + bb.width / 2;
            const cy = bb.y + bb.height / 2;
            const dist = Math.hypot(x - cx, y - cy);
            if (dist < bestDist) {
                bestDist = dist;
                bestIdx = i;
            }
        }
        if (bestIdx >= 0)
            this._selectWordRange(this._wordAnchorIndex, bestIdx);
    }

    _refreshWordStyles() {
        for (let i = 0; i < this._wordEntries.length; i++) {
            const { actor } = this._wordEntries[i];
            if (this._selectedIndices.has(i))
                actor.add_style_class_name('ocr-word-selected');
            else
                actor.remove_style_class_name('ocr-word-selected');
        }
    }

    _showStatus(message, allowReselect) {
        this._statusLabel.text = message;
        this._copyBtn.visible = false;
        this._copyAllBtn.visible = false;
        this._reselectBtn.visible = allowReselect;
        this._actionBar.visible = true;
        this._positionActionBar();
    }

    _updateSelectionUi() {
        const total = this._wordEntries.length;
        const selected = this._selectedIndices.size;

        if (total === 0) {
            this._showStatus('No text detected in this area', true);
            this._copyAllToolbarBtn.reactive = false;
            this._copyAllToolbarBtn.opacity = 110;
            return;
        }

        this._copyAllToolbarBtn.reactive = true;
        this._copyAllToolbarBtn.opacity = 255;

        if (selected > 0) {
            this._statusLabel.text = `${selected} of ${total} words selected`;
            this._copyBtn.label = 'Copy Selected (Ctrl+C)';
            this._copyBtn.visible = true;
            this._copyAllBtn.visible = selected < total;
        } else {
            this._statusLabel.text = `${total} words — click or drag to select`;
            this._copyBtn.label = 'Copy All (Enter)';
            this._copyBtn.visible = true;
            this._copyAllBtn.visible = false;
        }

        this._reselectBtn.visible = true;
        this._actionBar.visible = true;
        this._positionActionBar();
    }

    _assembleSelectedText() {
        if (this._selectedIndices.size === 0)
            return this._ocrResult?.text || '';

        const sorted = Array.from(this._selectedIndices).sort((a, b) => a - b);
        const byLine = new Map();
        for (const idx of sorted) {
            const entry = this._wordEntries[idx];
            if (!byLine.has(entry.lineIndex))
                byLine.set(entry.lineIndex, { blockId: entry.blockId, words: [] });
            byLine.get(entry.lineIndex).words.push(entry.word.text);
        }

        const lineTexts = [];
        let prevBlock = null;
        for (const [, group] of byLine) {
            if (this._mode === 'default' && prevBlock !== null && group.blockId !== prevBlock)
                lineTexts.push('');
            lineTexts.push(group.words.join(' '));
            prevBlock = group.blockId;
        }

        if (this._mode === 'single_line')
            return lineTexts.filter(Boolean).join(' ');
        if (this._mode === 'table')
            return lineTexts.filter(Boolean).join('\t');
        return lineTexts.join('\n');
    }

    _copyText(forceAll) {
        if (!this._ocrResult)
            return;

        const text = forceAll ? (this._ocrResult.text || '') : this._assembleSelectedText();
        if (!text.trim())
            return;

        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);

        const preview = text.length > 80 ? `${text.slice(0, 80)}…` : text;
        Main.notify('Copied text to clipboard', preview.replace(/\n+/g, ' '));

        if (this._settings.get_boolean('auto-close-on-copy'))
            this.close();
    }

    // -----------------------------------------------------------------------
    // Keyboard handling via Clutter.KeyController
    // -----------------------------------------------------------------------

    _syncModifiers(ctrl) {
        this._shiftHeld = keyControllerHasModifier(ctrl, Clutter.ModifierType.SHIFT_MASK);
        this._ctrlHeld = keyControllerHasModifier(ctrl, Clutter.ModifierType.CONTROL_MASK);
    }

    _onKeyPress(ctrl) {
        this._syncModifiers(ctrl);
        const [, sym] = ctrl.get_key();

        if (sym === Clutter.KEY_Shift_L || sym === Clutter.KEY_Shift_R)
            this._shiftHeld = true;
        if (sym === Clutter.KEY_Control_L || sym === Clutter.KEY_Control_R)
            this._ctrlHeld = true;

        if (sym === Clutter.KEY_Escape) {
            this.close();
            return;
        }

        if (this._ctrlHeld && (sym === Clutter.KEY_c || sym === Clutter.KEY_C)) {
            this._copyText(false);
            return;
        }

        if (this._ctrlHeld && (sym === Clutter.KEY_a || sym === Clutter.KEY_A)) {
            if (this._wordEntries.length > 0)
                this._selectWordRange(0, this._wordEntries.length - 1);
            return;
        }

        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter)
            this._copyText(false);
    }

    _onKeyRelease(ctrl) {
        this._syncModifiers(ctrl);
        const [, sym] = ctrl.get_key();
        if (sym === Clutter.KEY_Shift_L || sym === Clutter.KEY_Shift_R)
            this._shiftHeld = false;
        if (sym === Clutter.KEY_Control_L || sym === Clutter.KEY_Control_R)
            this._ctrlHeld = false;
    }

    _setCursor(cursorType) {
        try {
            global.stage.get_grab_actor()?.set_cursor_type(cursorType);
        } catch (_e) {
            // Ignore on older GNOME Shell versions
        }
    }

    close() {
        if (!this._isOpen)
            return;
        this._isOpen = false;
        this._requestSeq++;

        this._setCursor(Clutter.CursorType.DEFAULT);

        if (this._modalGrab) {
            Main.popModal(this._modalGrab);
            this._modalGrab = null;
        }

        if (this._container) {
            Main.layoutManager.removeChrome(this._container);
            this._container.destroy();
            this._container = null;
        }

        this._stageTexture = null;

        for (const path of this._tempFiles) {
            try {
                Gio.File.new_for_path(path).delete(null);
            } catch (_e) {
                // Ignore cleanup failure
            }
        }
        this._tempFiles = [];

        this._onClosed?.();
    }
}
