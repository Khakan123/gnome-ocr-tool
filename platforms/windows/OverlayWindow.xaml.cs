using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace ScreenLens;

public partial class OverlayWindow : Window
{
    private sealed record WordEntry(string Text, int LineIndex, int BlockId, Rect Box, Border Control);

    private readonly OcrClient _ocrClient;
    private readonly string _capturePath;

    private string _mode = "default";
    private bool _draggingRegion;
    private System.Windows.Point _dragStart;
    private System.Windows.Point _lastPointer;
    private Rect? _selection;

    private string _ocrFullText = "";
    private readonly List<WordEntry> _words = new();
    private readonly HashSet<int> _selectedIndices = new();
    private bool _selectingWords;
    private int _wordAnchorIndex = -1;
    private int _requestSeq;

    public OverlayWindow(OcrClient ocrClient)
    {
        _ocrClient = ocrClient;
        InitializeComponent();

        // Capture full virtual screen before showing the overlay.
        Left = SystemParameters.VirtualScreenLeft;
        Top = SystemParameters.VirtualScreenTop;
        Width = SystemParameters.VirtualScreenWidth;
        Height = SystemParameters.VirtualScreenHeight;

        _capturePath = Path.Combine(Path.GetTempPath(), $"screenlens-{Guid.NewGuid():N}.png");
        CaptureVirtualScreen(_capturePath);

        var bmp = new BitmapImage();
        bmp.BeginInit();
        bmp.CacheOption = BitmapCacheOption.OnLoad;
        bmp.UriSource = new Uri(_capturePath);
        bmp.EndInit();
        BackgroundImage.Source = bmp;

        Loaded += (_, _) =>
        {
            ResetMasksToFullDim();
            Cursor = System.Windows.Input.Cursors.Cross;
            Activate();
            Focus();
        };
        Closed += (_, _) =>
        {
            try { File.Delete(_capturePath); } catch { }
        };
    }

    private static void CaptureVirtualScreen(string path)
    {
        var bounds = System.Windows.Forms.SystemInformation.VirtualScreen;
        using var bitmap = new Bitmap(bounds.Width, bounds.Height, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        using var g = Graphics.FromImage(bitmap);
        g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
        bitmap.Save(path, ImageFormat.Png);
    }

    private void ResetMasksToFullDim()
    {
        Canvas.SetLeft(TopMask, 0);
        Canvas.SetTop(TopMask, 0);
        TopMask.Width = ActualWidth;
        TopMask.Height = ActualHeight;
        BottomMask.Width = BottomMask.Height = 0;
        LeftMask.Width = LeftMask.Height = 0;
        RightMask.Width = RightMask.Height = 0;
        SelectionBorder.Visibility = Visibility.Collapsed;
    }

    private void UpdateMasks(Rect rect)
    {
        double x = Math.Max(0, rect.X);
        double y = Math.Max(0, rect.Y);
        double w = Math.Max(0, Math.Min(ActualWidth - x, rect.Width));
        double h = Math.Max(0, Math.Min(ActualHeight - y, rect.Height));

        Canvas.SetLeft(TopMask, 0); Canvas.SetTop(TopMask, 0);
        TopMask.Width = ActualWidth; TopMask.Height = y;

        Canvas.SetLeft(BottomMask, 0); Canvas.SetTop(BottomMask, y + h);
        BottomMask.Width = ActualWidth; BottomMask.Height = Math.Max(0, ActualHeight - (y + h));

        Canvas.SetLeft(LeftMask, 0); Canvas.SetTop(LeftMask, y);
        LeftMask.Width = x; LeftMask.Height = h;

        Canvas.SetLeft(RightMask, x + w); Canvas.SetTop(RightMask, y);
        RightMask.Width = Math.Max(0, ActualWidth - (x + w)); RightMask.Height = h;

        Canvas.SetLeft(SelectionBorder, Math.Max(0, x - 2));
        Canvas.SetTop(SelectionBorder, Math.Max(0, y - 2));
        SelectionBorder.Width = w + 4;
        SelectionBorder.Height = h + 4;
        SelectionBorder.Visibility = (w > 0 && h > 0) ? Visibility.Visible : Visibility.Collapsed;
    }

    private void DrawCanvas_MouseRightButtonDown(object sender, MouseButtonEventArgs e) => Close();

    private void DrawCanvas_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        ClearWords();
        _ocrFullText = "";
        CopyAllToolbarBtn.IsEnabled = false;
        ActionBar.Visibility = Visibility.Collapsed;

        var p = e.GetPosition(DrawCanvas);
        _draggingRegion = true;
        _dragStart = p;
        _lastPointer = p;
        _selection = new Rect(p, new System.Windows.Size(0, 0));
        UpdateMasks(_selection.Value);
        DrawCanvas.CaptureMouse();
    }

    private void DrawCanvas_MouseMove(object sender, System.Windows.Input.MouseEventArgs e)
    {
        var p = e.GetPosition(DrawCanvas);
        if (_selectingWords && _wordAnchorIndex >= 0)
        {
            UpdateWordRangeAtPoint(p);
            return;
        }
        if (!_draggingRegion) return;

        if (Keyboard.Modifiers.HasFlag(ModifierKeys.Shift) && _selection is Rect sel)
        {
            double dx = p.X - _lastPointer.X;
            double dy = p.Y - _lastPointer.Y;
            _dragStart = new System.Windows.Point(_dragStart.X + dx, _dragStart.Y + dy);
            double nx = Math.Max(0, Math.Min(ActualWidth - sel.Width, sel.X + dx));
            double ny = Math.Max(0, Math.Min(ActualHeight - sel.Height, sel.Y + dy));
            _selection = new Rect(nx, ny, sel.Width, sel.Height);
        }
        else
        {
            _selection = new Rect(
                Math.Min(_dragStart.X, p.X),
                Math.Min(_dragStart.Y, p.Y),
                Math.Abs(p.X - _dragStart.X),
                Math.Abs(p.Y - _dragStart.Y));
        }
        _lastPointer = p;
        UpdateMasks(_selection.Value);
    }

    private async void DrawCanvas_MouseLeftButtonUp(object sender, MouseButtonEventArgs e)
    {
        if (_selectingWords)
        {
            _selectingWords = false;
            return;
        }
        if (!_draggingRegion) return;
        _draggingRegion = false;
        DrawCanvas.ReleaseMouseCapture();

        if (_selection is not Rect sel || sel.Width < 10 || sel.Height < 10)
        {
            ResetSelection();
            return;
        }

        await RunOcrAsync(sel);
    }

    private async Task RunOcrAsync(Rect sel)
    {
        int seq = ++_requestSeq;
        ClearWords();
        ShowStatus("Extracting text…", false);

        try
        {
            var resp = await _ocrClient.OcrRegionAsync(
                _capturePath,
                sel,
                new System.Windows.Size(ActualWidth, ActualHeight),
                _mode);

            if (seq != _requestSeq) return;
            _ocrFullText = resp.Text ?? "";
            RenderWords(resp.Lines ?? new List<OcrLineResult>());
            UpdateSelectionUi();
            Cursor = System.Windows.Input.Cursors.Arrow;
        }
        catch (Exception ex)
        {
            if (seq != _requestSeq) return;
            ShowStatus($"OCR error: {ex.Message}", true);
        }
    }

    private void ClearWords()
    {
        WordsCanvas.Children.Clear();
        _words.Clear();
        _selectedIndices.Clear();
        _selectingWords = false;
        _wordAnchorIndex = -1;
    }

    private void RenderWords(List<OcrLineResult> lines)
    {
        ClearWords();
        for (int lineIdx = 0; lineIdx < lines.Count; lineIdx++)
        {
            var line = lines[lineIdx];
            foreach (var wd in line.Words)
            {
                if (wd.BBox.Width <= 0 || wd.BBox.Height <= 0) continue;
                int idx = _words.Count;
                var box = new Rect(wd.BBox.X, wd.BBox.Y, wd.BBox.Width, wd.BBox.Height);
                var border = new Border
                {
                    Width = Math.Max(6, box.Width + 4),
                    Height = Math.Max(8, box.Height + 4),
                    CornerRadius = new CornerRadius(3),
                    BorderThickness = new Thickness(1),
                    Background = new SolidColorBrush(System.Windows.Media.Color.FromArgb(30, 255, 255, 255)),
                    BorderBrush = new SolidColorBrush(System.Windows.Media.Color.FromArgb(85, 255, 255, 255)),
                    Cursor = System.Windows.Input.Cursors.Hand,
                };
                Canvas.SetLeft(border, box.X - 2);
                Canvas.SetTop(border, box.Y - 2);

                border.MouseLeftButtonDown += (_, ev) =>
                {
                    ev.Handled = true;
                    if (ev.ClickCount >= 2)
                    {
                        _selectedIndices.Clear();
                        _selectedIndices.Add(idx);
                        RefreshWordStyles();
                        CopyText(false);
                        return;
                    }
                    if (Keyboard.Modifiers.HasFlag(ModifierKeys.Control))
                    {
                        if (!_selectedIndices.Remove(idx)) _selectedIndices.Add(idx);
                        _wordAnchorIndex = idx;
                        RefreshWordStyles();
                        UpdateSelectionUi();
                        return;
                    }
                    if (Keyboard.Modifiers.HasFlag(ModifierKeys.Shift) && _wordAnchorIndex >= 0)
                    {
                        SelectWordRange(_wordAnchorIndex, idx);
                        return;
                    }
                    _selectingWords = true;
                    _wordAnchorIndex = idx;
                    SelectWordRange(idx, idx);
                };
                border.MouseEnter += (_, _) =>
                {
                    if (_selectingWords) SelectWordRange(_wordAnchorIndex, idx);
                };
                border.MouseLeftButtonUp += (_, _) => { _selectingWords = false; };

                WordsCanvas.Children.Add(border);
                _words.Add(new WordEntry(wd.Text, lineIdx, line.BlockId, box, border));
            }
        }
    }

    private void SelectWordRange(int a, int b)
    {
        int lo = Math.Min(a, b);
        int hi = Math.Max(a, b);
        _selectedIndices.Clear();
        for (int i = lo; i <= hi; i++) _selectedIndices.Add(i);
        RefreshWordStyles();
        UpdateSelectionUi();
    }

    private void UpdateWordRangeAtPoint(System.Windows.Point p)
    {
        if (_words.Count == 0) return;
        int bestIdx = 0;
        double bestDist = double.MaxValue;
        for (int i = 0; i < _words.Count; i++)
        {
            var r = _words[i].Box;
            if (r.Contains(p)) { bestIdx = i; break; }
            double d = Math.Hypot(p.X - (r.X + r.Width / 2), p.Y - (r.Y + r.Height / 2));
            if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
        SelectWordRange(_wordAnchorIndex, bestIdx);
    }

    private void RefreshWordStyles()
    {
        var selBg = new SolidColorBrush(System.Windows.Media.Color.FromArgb(112, 53, 132, 228));
        var selBorder = new SolidColorBrush(System.Windows.Media.Color.FromRgb(98, 160, 234));
        var normBg = new SolidColorBrush(System.Windows.Media.Color.FromArgb(30, 255, 255, 255));
        var normBorder = new SolidColorBrush(System.Windows.Media.Color.FromArgb(85, 255, 255, 255));

        for (int i = 0; i < _words.Count; i++)
        {
            bool sel = _selectedIndices.Contains(i);
            _words[i].Control.Background = sel ? selBg : normBg;
            _words[i].Control.BorderBrush = sel ? selBorder : normBorder;
        }
    }

    private void ShowStatus(string message, bool allowReselect)
    {
        StatusText.Text = message;
        CopyPrimaryBtn.Visibility = Visibility.Collapsed;
        CopyAllActionBtn.Visibility = Visibility.Collapsed;
        ReselectBtn.Visibility = allowReselect ? Visibility.Visible : Visibility.Collapsed;
        ActionBar.Visibility = Visibility.Visible;
        PositionActionBar();
    }

    private void UpdateSelectionUi()
    {
        int total = _words.Count;
        int sel = _selectedIndices.Count;
        if (total == 0)
        {
            ShowStatus("No text detected in this area", true);
            CopyAllToolbarBtn.IsEnabled = false;
            return;
        }
        CopyAllToolbarBtn.IsEnabled = true;
        if (sel > 0)
        {
            StatusText.Text = $"{sel} of {total} words selected";
            CopyPrimaryBtn.Content = "Copy Selected (Ctrl+C)";
            CopyPrimaryBtn.Visibility = Visibility.Visible;
            CopyAllActionBtn.Visibility = sel < total ? Visibility.Visible : Visibility.Collapsed;
        }
        else
        {
            StatusText.Text = $"{total} words — click or drag to select";
            CopyPrimaryBtn.Content = "Copy All (Enter)";
            CopyPrimaryBtn.Visibility = Visibility.Visible;
            CopyAllActionBtn.Visibility = Visibility.Collapsed;
        }
        ReselectBtn.Visibility = Visibility.Visible;
        ActionBar.Visibility = Visibility.Visible;
        PositionActionBar();
    }

    private void PositionActionBar()
    {
        if (_selection is not Rect sel) return;
        ActionBar.UpdateLayout();
        double w = ActionBar.ActualWidth > 0 ? ActionBar.ActualWidth : 280;
        double h = ActionBar.ActualHeight > 0 ? ActionBar.ActualHeight : 38;
        double margin = 12;
        double x = Math.Max(margin, Math.Min(ActualWidth - w - margin, sel.X + (sel.Width - w) / 2));
        double y = sel.Y + sel.Height + margin;
        if (y + h + margin > ActualHeight) y = Math.Max(margin, sel.Y - h - margin);
        Canvas.SetLeft(ActionBar, x);
        Canvas.SetTop(ActionBar, y);
    }

    private string AssembleSelectedText()
    {
        if (_selectedIndices.Count == 0) return _ocrFullText;
        var sorted = _selectedIndices.OrderBy(i => i).ToList();
        var byLine = new List<(int LineIdx, int BlockId, List<string> Words)>();
        foreach (int idx in sorted)
        {
            var w = _words[idx];
            if (byLine.Count > 0 && byLine[^1].LineIdx == w.LineIndex)
                byLine[^1].Words.Add(w.Text);
            else
                byLine.Add((w.LineIndex, w.BlockId, new List<string> { w.Text }));
        }

        var lines = new List<string>();
        int? prevBlock = null;
        foreach (var g in byLine)
        {
            if (_mode == "default" && prevBlock.HasValue && g.BlockId != prevBlock.Value)
                lines.Add("");
            lines.Add(string.Join(" ", g.Words));
            prevBlock = g.BlockId;
        }

        if (_mode == "single_line") return string.Join(" ", lines.Where(l => !string.IsNullOrEmpty(l)));
        if (_mode == "table") return string.Join("\t", lines.Where(l => !string.IsNullOrEmpty(l)));
        return string.Join("\n", lines);
    }

    private void CopyText(bool forceAll)
    {
        string text = forceAll ? _ocrFullText : AssembleSelectedText();
        if (string.IsNullOrWhiteSpace(text)) return;
        System.Windows.Clipboard.SetText(text);
        Close();
    }

    private void ResetSelection()
    {
        _requestSeq++;
        _selection = null;
        _ocrFullText = "";
        ClearWords();
        ActionBar.Visibility = Visibility.Collapsed;
        CopyAllToolbarBtn.IsEnabled = false;
        ResetMasksToFullDim();
        Cursor = System.Windows.Input.Cursors.Cross;
    }

    private async void SingleLineBtn_Click(object sender, RoutedEventArgs e)
    {
        _mode = SingleLineBtn.IsChecked == true ? "single_line" : "default";
        TableBtn.IsChecked = false;
        if (_selection is Rect sel && _words.Count > 0) await RunOcrAsync(sel);
    }

    private async void TableBtn_Click(object sender, RoutedEventArgs e)
    {
        _mode = TableBtn.IsChecked == true ? "table" : "default";
        SingleLineBtn.IsChecked = false;
        if (_selection is Rect sel && _words.Count > 0) await RunOcrAsync(sel);
    }

    private void CopyPrimaryBtn_Click(object sender, RoutedEventArgs e) => CopyText(false);
    private void CopyAllBtn_Click(object sender, RoutedEventArgs e) => CopyText(true);
    private void NewAreaBtn_Click(object sender, RoutedEventArgs e) => ResetSelection();
    private void CloseBtn_Click(object sender, RoutedEventArgs e) => Close();

    private void Window_KeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key == Key.Escape) { Close(); return; }
        if (e.Key == Key.Enter) { CopyText(false); return; }
        if (Keyboard.Modifiers.HasFlag(ModifierKeys.Control))
        {
            if (e.Key == Key.C) CopyText(false);
            else if (e.Key == Key.A && _words.Count > 0) SelectWordRange(0, _words.Count - 1);
        }
    }
}
