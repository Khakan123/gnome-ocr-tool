import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import { OcrClient } from './ocrClient.js';
import { OcrOverlay } from './overlay.js';

const SHORTCUT_KEY = 'shortcut';

export default class GnomeOcrToolExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._ocrClient = new OcrClient(this.path, this._settings);
        this._overlay = null;

        this._indicator = new PanelMenu.Button(0.0, this.metadata.name, true);
        const icon = new St.Icon({
            icon_name: 'scanner-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(icon);
        if (this._indicator._clickGesture) {
            this._indicator._clickGesture.connect('recognize', () => {
                const btn = this._indicator._clickGesture.get_button?.() ?? Clutter.BUTTON_PRIMARY;
                if (btn === Clutter.BUTTON_PRIMARY)
                    this._launchOverlay();
            });
        } else {
            const clickGesture = new Clutter.ClickGesture({
                required_button: Clutter.BUTTON_PRIMARY,
            });
            clickGesture.connect('recognize', () => {
                this._launchOverlay();
            });
            this._indicator.add_action(clickGesture);
        }

        Main.panel.addToStatusArea(this.uuid, this._indicator);

        Main.wm.addKeybinding(
            SHORTCUT_KEY,
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._launchOverlay()
        );
    }

    _launchOverlay() {
        console.log('[gnome-ocr-tool] Launching OCR overlay');
        if (this._overlay) {
            this._overlay.close();
            this._overlay = null;
            return;
        }

        this._overlay = new OcrOverlay({
            ocrClient: this._ocrClient,
            settings: this._settings,
            onClosed: () => {
                this._overlay = null;
            },
        });
        this._overlay.open().catch(err => {
            console.error(`[gnome-ocr-tool] Failed to open overlay: ${err.message}`);
            this._overlay = null;
        });
    }

    disable() {
        Main.wm.removeKeybinding(SHORTCUT_KEY);

        if (this._overlay) {
            this._overlay.close();
            this._overlay = null;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        if (this._ocrClient) {
            this._ocrClient.destroy();
            this._ocrClient = null;
        }

        this._settings = null;
    }
}
