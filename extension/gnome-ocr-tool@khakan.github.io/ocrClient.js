import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * Manages a long-lived Python ScreenAI OCR daemon over stdin/stdout JSON lines.
 * Keeping the worker alive avoids reloading libchromescreenai.so on every capture.
 */
export class OcrClient {
    constructor(extensionPath, settings) {
        this._extensionPath = extensionPath;
        this._settings = settings;
        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        this._cancellable = null;
        this._nextId = 1;
        this._pending = new Map();
        this._destroyed = false;
    }

    _ensureRunning() {
        if (this._proc)
            return;

        const backendDir = GLib.build_filenamev([this._extensionPath, 'backend']);
        const scriptFile = Gio.File.new_for_path(
            GLib.build_filenamev([backendDir, 'ocr_daemon.py'])
        );
        if (!scriptFile.query_exists(null)) {
            throw new Error(
                `OCR backend not found at ${scriptFile.get_path()}. Re-run install.sh.`
            );
        }

        const launcher = new Gio.SubprocessLauncher({
            flags:
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_PIPE,
        });
        launcher.set_cwd(this._extensionPath);
        launcher.setenv('PYTHONPATH', this._extensionPath, true);
        launcher.setenv('PYTHONUNBUFFERED', '1', true);

        const customDir = this._settings?.get_string('screen-ai-dir')?.trim();
        if (customDir)
            launcher.setenv('GNOME_OCR_SCREEN_AI_DIR', customDir, true);

        const argv = ['python3', '-m', 'backend.ocr_daemon', '--serve'];
        this._proc = launcher.spawnv(argv);
        this._stdin = this._proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
            close_base_stream: true,
        });
        this._cancellable = new Gio.Cancellable();

        this._proc.wait_async(null, (proc, res) => {
            try {
                proc.wait_finish(res);
            } catch (_e) {
                // Ignore wait cancellation
            }
            if (this._proc === proc)
                this._handleExit('OCR daemon exited unexpectedly.');
        });

        this._readLoop();
    }

    _readLoop() {
        if (!this._stdout || this._destroyed)
            return;

        this._stdout.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (stream, res) => {
                let lineBytes;
                try {
                    [lineBytes] = stream.read_line_finish(res);
                } catch (err) {
                    if (!err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._handleExit(`OCR daemon read error: ${err.message}`);
                    return;
                }

                if (lineBytes === null) {
                    this._handleExit('OCR daemon closed stdout.');
                    return;
                }

                const text = new TextDecoder().decode(lineBytes).trim();
                if (text) {
                    try {
                        const msg = JSON.parse(text);
                        const entry = this._pending.get(msg.id);
                        if (entry) {
                            this._pending.delete(msg.id);
                            if (msg.ok)
                                entry.resolve(msg);
                            else
                                entry.reject(new Error(msg.error || 'Unknown OCR error'));
                        }
                    } catch (err) {
                        console.warn(`[gnome-ocr-tool] Invalid JSON from daemon: ${err.message}`);
                    }
                }

                this._readLoop();
            }
        );
    }

    _handleExit(reason) {
        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        for (const [, entry] of this._pending)
            entry.reject(new Error(reason));
        this._pending.clear();
    }

    request(payload) {
        if (this._destroyed)
            return Promise.reject(new Error('OCR client has been destroyed.'));

        try {
            this._ensureRunning();
        } catch (err) {
            return Promise.reject(err);
        }

        const id = this._nextId++;
        const wire = `${JSON.stringify({ id, ...payload })}\n`;
        const bytes = new TextEncoder().encode(wire);

        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject });
            try {
                this._stdin.write_all(bytes, null);
                this._stdin.flush(null);
            } catch (err) {
                this._pending.delete(id);
                this._handleExit(`Failed to write to OCR daemon: ${err.message}`);
                reject(err);
            }
        });
    }

    ocrRegion({ imagePath, crop, stageSize, mode = 'default' }) {
        return this.request({
            cmd: 'ocr',
            image_path: imagePath,
            crop,
            stage_size: stageSize,
            mode,
        });
    }

    ping() {
        return this.request({ cmd: 'ping' });
    }

    destroy() {
        this._destroyed = true;
        if (this._stdin) {
            try {
                const bye = new TextEncoder().encode('{"id":0,"cmd":"quit"}\n');
                this._stdin.write_all(bye, null);
                this._stdin.flush(null);
            } catch (_e) {
                // Best-effort shutdown
            }
        }
        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (_e) {
                // Ignore
            }
        }
        this._handleExit('Extension disabled.');
    }
}
