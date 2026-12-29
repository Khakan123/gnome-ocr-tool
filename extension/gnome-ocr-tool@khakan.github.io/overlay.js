import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const MIN_SELECTION_SIZE = 10;

/**
 * PowerToys Text Extractor-style fullscreen overlay:
 * - Freezes the screen with a dimmed 4-mask backdrop around the selection box.
 * - Floating top-center toolbar (Single-Line, Table, Copy All, New Selection, Close).
 * - Hold Shift while dragging to move the selection box.
 * - After releasing the mouse, runs Chrome ScreenAI OCR on the selected region and
 *   renders interactive word boxes directly over the text so you can click/drag to
 *   select specific words and copy (Ctrl+C, Enter, double-click, or Copy All).
 */
export class OcrOverlay {
    constructor({ ocrClient, settings, onClosed }) {
        this._ocrClient = ocrClient;
        this._settings = settings;
        this._onClosed = onClosed;

        this._isOpen = false;
        this._modalGrab = null;
        this._capturePath = null;

        this._mode = this._settings.get_string('default-mode') || 'default';
        this._draggingRegion = false;
        this._startX = 0;
        this._startY = 0;
        this._lastPointerX = 0;
        this._lastPointerY = 0;
        this._selection = null; // { x, y, width, height }

        this._ocrResult = null;
        this._wordEntries = []; // [{ word, lineIndex, blockId, bbox, actor }]
        this._selectedIndices = new Set();
        this._selectingWords = false;
        this._wordAnchorIndex = -1;
        this._requestSeq = 0;
    }

    async open() {
        if (this._isOpen)
            return;
        this._isOpen = true;

        let stageContent = null;
        const screenshot = new Shell.Screenshot();

        // 1. Freeze the stage into a texture (instant visual freeze).
        if (typeof screenshot.screenshot_stage_to_content === 'function') {
            try {
                [stageContent] = await this._screenshotStageToContent(screenshot);
            } catch (err) {
                console.warn(`[gnome-ocr-tool] stage_to_content fallback: ${err.message}`);
            }
        }

        // 2. Capture full-screen PNG to a temp file BEFORE showing our overlay actors.
        try {
            this._capturePath = await this._captureFullScreenPng(screenshot);
        } catch (err) {
            this._isOpen = false;
            Main.notify('GNOME OCR Tool', `Screen capture failed: ${err.message}`);
            this._onClosed?.();
            return;
        }

        this._buildUi(stageContent);
    }

    _screenshotStageToContent(screenshot) {
        return new Promise((resolve, reject) => {
            screenshot.screenshot_stage_to_content((src, res) => {
                try {
                    const content = src.screenshot_stage_to_content_finish(res);
                    resolve([content]);
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    _captureFullScreenPng(screenshot) {
        const tmpPath = GLib.build_filenamev([
            GLib.get_tmp_dir(),
            `gnome-ocr-tool-${GLib.get_monotonic_time()}.png`,
        ]);
        const file = Gio.File.new_for_path(tmpPath);
        const stream = file.replace(null, false, Gio.FileCreateFlags.PRIVATE, null);

        return new Promise((resolve, reject) => {
            screenshot.screenshot(false, stream, (src, res) => {
                try {
                    const [success] = src.screenshot_finish(res);
                    stream.close(null);
                    if (!success)
                        throw new Error('Shell.Screenshot.screenshot returned false');
                    resolve(tmpPath);
                } catch (err) {
                    try {
                        stream.close(null);
                    } catch (_e) {
                        // Ignore
                    }
                    reject(err);
                }
            });
        });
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
        if (stageContent) {
            this._backdrop = new St.Widget({
                x: 0,
                y: 0,
                width: stageW,
                height: stageH,
                reactive: false,
            });
            this._backdrop.set_content(stageContent);
            this._container.add_child(this._backdrop);
        }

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

        // Interactive canvas for drawing the region
        this._canvas = new St.Widget({
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            reactive: true,
        });
        this._canvas.connect('button-press-event', (_a, event) => this._onCanvasPress(event));
        this._canvas.connect('motion-event', (_a, event) => this._onCanvasMotion(event));
        this._canvas.connect('button-release-event', (_a, event) => this._onCanvasRelease(event));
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

        // Keyboard handling (Esc, Ctrl+C, Ctrl+A, Enter)
        this._container.connect('key-press-event', (_a, event) => this._onKeyPress(event));

        this._resetMasksToFullDim();

        Main.layoutManager.uiGroup.add_child(this._container);
        this._modalGrab = Main.pushModal(this._container, {
            actionMode: Shell.ActionMode.NORMAL,
        });
        global.stage.set_key_focus(this._container);
        this._setCursor(Meta.Cursor.CROSSHAIR);
    }

    _buildToolbar() {
        this._toolbar = new St.BoxLayout({
            style_class: 'ocr-toolbar',
            reactive: true,
            vertical: false,
        });
        // Prevent clicks on toolbar from bubbling to canvas
        this._toolbar.connect('button-press-event', () => Clutter.EVENT_STOP);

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
        this._container.add_child(this._toolbar);
        this._positionToolbar();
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

    _positionToolbar() {
        const monitor = Main.layoutManager.primaryMonitor;
        const [, natW] = this._toolbar.get_preferred_width(-1);
        const x = Math.round(monitor.x + (monitor.width - natW) / 2);
        const y = monitor.y + 18;
        this._toolbar.set_position(x, y);
    }

    _buildActionBar() {
        this._actionBar = new St.BoxLayout({
            style_class: 'ocr-action-bar',
            reactive: true,
            visible: false,
        });
        this._actionBar.connect('button-press-event', () => Clutter.EVENT_STOP);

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
        // If we already have a selection, re-run OCR with the new formatting mode.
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
        this._setCursor(Meta.Cursor.CROSSHAIR);
    }

    _clearWordBoxes() {
        this._wordsLayer.destroy_all_children();
        this._wordEntries = [];
        this._selectedIndices.clear();
        this._selectingWords = false;
        this._wordAnchorIndex = -1;
    }

    // -----------------------------------------------------------------------
    // Pointer events for region drawing & Shift-repositioning
    // -----------------------------------------------------------------------

    _onCanvasPress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._clearWordBoxes();
        this._ocrResult = null;
        this._actionBar.visible = false;
        this._copyAllToolbarBtn.reactive = false;
        this._copyAllToolbarBtn.opacity = 110;

        this._draggingRegion = true;
        this._startX = x;
        this._startY = y;
        this._lastPointerX = x;
        this._lastPointerY = y;
        this._selection = { x, y, width: 0, height: 0 };
        this._updateMasksForRect(this._selection);
        this._setCursor(Meta.Cursor.CROSSHAIR);
        return Clutter.EVENT_STOP;
    }

    _onCanvasMotion(event) {
        const [x, y] = event.get_coords();

        if (this._selectingWords) {
            this._updateWordRangeAtPoint(x, y);
            return Clutter.EVENT_STOP;
        }

        if (!this._draggingRegion)
            return Clutter.EVENT_PROPAGATE;

        const state = event.get_state();
        const shiftHeld = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;

        if (shiftHeld && this._selection) {
            const dx = x - this._lastPointerX;
            const dy = y - this._lastPointerY;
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
            const rx = Math.min(this._startX, x);
            const ry = Math.min(this._startY, y);
            const rw = Math.abs(x - this._startX);
            const rh = Math.abs(y - this._startY);
            this._selection = { x: rx, y: ry, width: rw, height: rh };
        }

        this._lastPointerX = x;
        this._lastPointerY = y;
        this._updateMasksForRect(this._selection);
        return Clutter.EVENT_STOP;
    }

    _onCanvasRelease(event) {
        if (this._selectingWords) {
            this._selectingWords = false;
            return Clutter.EVENT_STOP;
        }

        if (!this._draggingRegion)
            return Clutter.EVENT_PROPAGATE;

        this._draggingRegion = false;

        if (
            !this._selection ||
            this._selection.width < MIN_SELECTION_SIZE ||
            this._selection.height < MIN_SELECTION_SIZE
        ) {
            this._resetSelection();
            return Clutter.EVENT_STOP;
        }

        this._runOcrOnSelection();
        return Clutter.EVENT_STOP;
    }

    // -----------------------------------------------------------------------
    // OCR execution & in-place word highlight rendering
    // -----------------------------------------------------------------------

    async _runOcrOnSelection() {
        const seq = ++this._requestSeq;
        this._clearWordBoxes();
        this._showStatus('Extracting text…', false);

        try {
            const resp = await this._ocrClient.ocrRegion({
                imagePath: this._capturePath,
                crop: this._selection,
                stageSize: {
                    width: global.stage.width,
                    height: global.stage.height,
                },
                mode: this._mode,
            });

            if (!this._isOpen || seq !== this._requestSeq)
                return;

            this._ocrResult = resp;
            this._renderWordBoxes(resp.lines || []);
            this._updateSelectionUi();
            this._setCursor(Meta.Cursor.DEFAULT);
        } catch (err) {
            if (!this._isOpen || seq !== this._requestSeq)
                return;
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

                actor.connect('enter-event', () => {
                    actor.add_style_pseudo_class('hover');
                    if (this._selectingWords)
                        this._selectWordRange(this._wordAnchorIndex, idx);
                    return Clutter.EVENT_PROPAGATE;
                });
                actor.connect('leave-event', () => {
                    actor.remove_style_pseudo_class('hover');
                    return Clutter.EVENT_PROPAGATE;
                });
                actor.connect('button-press-event', (_a, event) =>
                    this._onWordPress(idx, event)
                );
                actor.connect('button-release-event', () => {
                    this._selectingWords = false;
                    return Clutter.EVENT_STOP;
                });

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

    _onWordPress(idx, event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        // Double-click copies that single word immediately.
        if (event.get_click_count() >= 2) {
            this._selectedIndices.clear();
            this._selectedIndices.add(idx);
            this._refreshWordStyles();
            this._copyText(false);
            return Clutter.EVENT_STOP;
        }

        const state = event.get_state();
        const ctrlHeld = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (ctrlHeld) {
            if (this._selectedIndices.has(idx))
                this._selectedIndices.delete(idx);
            else
                this._selectedIndices.add(idx);
            this._wordAnchorIndex = idx;
            this._refreshWordStyles();
            this._updateSelectionUi();
            return Clutter.EVENT_STOP;
        }

        this._selectingWords = true;
        this._wordAnchorIndex = idx;
        this._selectWordRange(idx, idx);
        return Clutter.EVENT_STOP;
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

        // Find the word under the pointer, or the nearest word center inside the selection.
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < this._wordEntries.length; i++) {
            const bb = this._wordEntries[i].bbox;
            const cx = bb.x + bb.width / 2;
            const cy = bb.y + bb.height / 2;
            if (x >= bb.x && x <= bb.x + bb.width && y >= bb.y && y <= bb.y + bb.height) {
                bestIdx = i;
                break;
            }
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
    // Keyboard shortcuts
    // -----------------------------------------------------------------------

    _onKeyPress(event) {
        const sym = event.get_key_symbol();
        const state = event.get_state();
        const ctrlHeld = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }

        if (ctrlHeld && (sym === Clutter.KEY_c || sym === Clutter.KEY_C)) {
            this._copyText(false);
            return Clutter.EVENT_STOP;
        }

        if (ctrlHeld && (sym === Clutter.KEY_a || sym === Clutter.KEY_A)) {
            if (this._wordEntries.length > 0) {
                this._selectWordRange(0, this._wordEntries.length - 1);
                return Clutter.EVENT_STOP;
            }
        }

        if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            this._copyText(false);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _setCursor(cursor) {
        try {
            global.display.set_cursor(cursor);
        } catch (_e) {
            // Cursor API may vary across GNOME Shell versions
        }
    }

    close() {
        if (!this._isOpen)
            return;
        this._isOpen = false;
        this._requestSeq++;

        this._setCursor(Meta.Cursor.DEFAULT);

        if (this._modalGrab) {
            Main.popModal(this._modalGrab);
            this._modalGrab = null;
        }

        if (this._container) {
            this._container.destroy();
            this._container = null;
        }

        if (this._capturePath) {
            try {
                Gio.File.new_for_path(this._capturePath).delete(null);
            } catch (_e) {
                // Ignore cleanup failure
            }
            this._capturePath = null;
        }

        this._onClosed?.();
    }
}
