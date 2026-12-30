using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Forms;
using System.Windows.Interop;

namespace ScreenLens;

public partial class App : System.Windows.Application
{
    private const int HotKeyId = 0x534C;
    private const uint ModShift = 0x0004;
    private const uint ModWin = 0x0008;
    private const uint VkT = 0x54;
    private const int WmHotkey = 0x0312;

    [DllImport("user32.dll")]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private readonly OcrClient _ocrClient = new();
    private NotifyIcon? _trayIcon;
    private HwndSource? _hotkeySource;
    private OverlayWindow? _activeOverlay;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        SetupTrayIcon();
        RegisterGlobalHotKey();
    }

    private void SetupTrayIcon()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Capture Text (Win+Shift+T)", null, (_, _) => ToggleOverlay());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit ScreenLens", null, (_, _) => Shutdown());

        _trayIcon = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "ScreenLens — Click or press Win+Shift+T",
            Visible = true,
            ContextMenuStrip = menu,
        };
        _trayIcon.MouseClick += (_, ev) =>
        {
            if (ev.Button == MouseButtons.Left)
                Dispatcher.Invoke(ToggleOverlay);
        };
    }

    private void RegisterGlobalHotKey()
    {
        var parameters = new HwndSourceParameters("ScreenLensHotKeyHost")
        {
            Width = 0,
            Height = 0,
            WindowStyle = 0,
        };
        _hotkeySource = new HwndSource(parameters);
        _hotkeySource.AddHook(WndProc);
        RegisterHotKey(_hotkeySource.Handle, HotKeyId, ModWin | ModShift, VkT);
    }

    private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == WmHotkey && wParam.ToInt32() == HotKeyId)
        {
            handled = true;
            ToggleOverlay();
        }
        return IntPtr.Zero;
    }

    private void ToggleOverlay()
    {
        if (_activeOverlay != null)
        {
            _activeOverlay.Close();
            _activeOverlay = null;
            return;
        }

        _activeOverlay = new OverlayWindow(_ocrClient);
        _activeOverlay.Closed += (_, _) => _activeOverlay = null;
        _activeOverlay.Show();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        if (_hotkeySource != null)
        {
            UnregisterHotKey(_hotkeySource.Handle, HotKeyId);
            _hotkeySource.Dispose();
        }
        if (_trayIcon != null)
        {
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
        }
        _ocrClient.Dispose();
        base.OnExit(e);
    }
}
