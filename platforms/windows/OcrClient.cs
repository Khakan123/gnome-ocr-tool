using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace ScreenLens;

public sealed record OcrBBox(
    [property: JsonPropertyName("x")] double X,
    [property: JsonPropertyName("y")] double Y,
    [property: JsonPropertyName("width")] double Width,
    [property: JsonPropertyName("height")] double Height
);

public sealed record OcrWordResult(
    [property: JsonPropertyName("text")] string Text,
    [property: JsonPropertyName("bbox")] OcrBBox BBox
);

public sealed record OcrLineResult(
    [property: JsonPropertyName("text")] string Text,
    [property: JsonPropertyName("block_id")] int BlockId,
    [property: JsonPropertyName("bbox")] OcrBBox? BBox,
    [property: JsonPropertyName("words")] List<OcrWordResult> Words
);

public sealed record OcrResponse(
    [property: JsonPropertyName("id")] int? Id,
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("text")] string? Text,
    [property: JsonPropertyName("error")] string? Error,
    [property: JsonPropertyName("lines")] List<OcrLineResult>? Lines
);

/// <summary>
/// Manages a long-lived `python -m core.daemon --serve` process over stdin/stdout JSON lines
/// so Chrome's chrome_screen_ai.dll stays warm in memory.
/// </summary>
public sealed class OcrClient : IDisposable
{
    private readonly SemaphoreSlim _lock = new(1, 1);
    private Process? _proc;
    private int _nextId = 1;

    private static string? ResolveRepoRoot()
    {
        var envRoot = Environment.GetEnvironmentVariable("SCREENLENS_ROOT");
        if (!string.IsNullOrWhiteSpace(envRoot) && File.Exists(Path.Combine(envRoot, "core", "daemon.py")))
            return envRoot;

        foreach (var start in new[] { AppContext.BaseDirectory, Directory.GetCurrentDirectory() })
        {
            var dir = new DirectoryInfo(start);
            for (int i = 0; i < 8 && dir != null; i++)
            {
                if (File.Exists(Path.Combine(dir.FullName, "core", "daemon.py")))
                    return dir.FullName;
                dir = dir.Parent;
            }
        }
        return null;
    }

    private void EnsureRunning()
    {
        if (_proc is { HasExited: false })
            return;

        var repoRoot = ResolveRepoRoot()
            ?? throw new FileNotFoundException(
                "Could not locate ScreenLens core/daemon.py. Set SCREENLENS_ROOT or run from the repo.");

        var psi = new ProcessStartInfo
        {
            FileName = "python",
            Arguments = "-m core.daemon --serve",
            WorkingDirectory = repoRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardInputEncoding = Encoding.UTF8,
        };
        psi.Environment["PYTHONPATH"] = repoRoot;
        psi.Environment["PYTHONUNBUFFERED"] = "1";

        _proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start python OCR daemon.");
    }

    public async Task<OcrResponse> OcrRegionAsync(
        string imagePath,
        System.Windows.Rect crop,
        System.Windows.Size stageSize,
        string mode = "default")
    {
        await _lock.WaitAsync();
        try
        {
            EnsureRunning();
            int id = _nextId++;
            var payload = new
            {
                id,
                cmd = "ocr",
                image_path = imagePath,
                crop = new { x = crop.X, y = crop.Y, width = crop.Width, height = crop.Height },
                stage_size = new { width = stageSize.Width, height = stageSize.Height },
                mode,
            };

            var line = JsonSerializer.Serialize(payload);
            await _proc!.StandardInput.WriteLineAsync(line);
            await _proc.StandardInput.FlushAsync();

            var respLine = await _proc.StandardOutput.ReadLineAsync()
                ?? throw new IOException("OCR daemon closed stdout unexpectedly.");

            var resp = JsonSerializer.Deserialize<OcrResponse>(respLine)
                ?? throw new InvalidDataException("Invalid JSON response from OCR daemon.");

            if (!resp.Ok)
                throw new InvalidOperationException(resp.Error ?? "Unknown OCR error");

            return resp;
        }
        finally
        {
            _lock.Release();
        }
    }

    public void Dispose()
    {
        try
        {
            if (_proc is { HasExited: false })
            {
                _proc.StandardInput.WriteLine("{\"id\":0,\"cmd\":\"quit\"}");
                _proc.StandardInput.Flush();
                if (!_proc.WaitForExit(1000))
                    _proc.Kill();
            }
        }
        catch
        {
            // Best-effort cleanup
        }
        _proc?.Dispose();
        _lock.Dispose();
    }
}
