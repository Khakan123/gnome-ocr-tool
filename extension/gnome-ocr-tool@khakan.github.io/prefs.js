import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class GnomeOcrToolPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });

        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Extraction Behavior',
            description: 'Configure default OCR formatting and overlay behavior.',
        });

        // Default formatting mode
        const modes = ['default', 'single_line', 'table'];
        const modeLabels = new Gtk.StringList({
            strings: ['Default (preserve lines)', 'Single line', 'Table (tab-separated)'],
        });
        const modeRow = new Adw.ComboRow({
            title: 'Default formatting mode',
            model: modeLabels,
            selected: Math.max(0, modes.indexOf(settings.get_string('default-mode'))),
        });
        modeRow.connect('notify::selected', () => {
            settings.set_string('default-mode', modes[modeRow.selected] || 'default');
        });
        behaviorGroup.add(modeRow);

        // Auto-close on copy
        const autoCloseRow = new Adw.SwitchRow({
            title: 'Close overlay after copying',
            subtitle: 'Dismiss the capture overlay automatically once text is copied',
        });
        settings.bind(
            'auto-close-on-copy',
            autoCloseRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        behaviorGroup.add(autoCloseRow);

        // Shortcut
        const shortcutEntry = new Adw.EntryRow({
            title: 'Activation shortcut',
            text: settings.get_strv('shortcut')[0] || '<Super><Shift>t',
        });
        shortcutEntry.connect('changed', () => {
            const val = shortcutEntry.get_text().trim();
            if (val)
                settings.set_strv('shortcut', [val]);
        });
        behaviorGroup.add(shortcutEntry);

        page.add(behaviorGroup);

        // ScreenAI Engine settings
        const engineGroup = new Adw.PreferencesGroup({
            title: 'Chrome ScreenAI Engine',
            description:
                'Leave blank to auto-detect from Chrome/Chromium or ~/.local/share/gnome-ocr-tool/screen_ai.',
        });

        const dirRow = new Adw.EntryRow({
            title: 'Custom ScreenAI directory',
            text: settings.get_string('screen-ai-dir'),
        });
        settings.bind('screen-ai-dir', dirRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        engineGroup.add(dirRow);

        page.add(engineGroup);
        window.add(page);
    }
}
