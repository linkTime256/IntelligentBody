using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

namespace DesktopRunner;

internal sealed class ScreenService
{
    private long _lastOwnInputMs;

    public void MarkOwnInput() => Interlocked.Exchange(ref _lastOwnInputMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public async Task<object> CaptureAsync(JsonElement payload, UiService ui)
    {
        var windowTitle = payload.TryGetProperty("window", out var wp) ? wp.GetString() : null;
        var wantOcr = payload.TryGetProperty("ocr", out var op) && op.ValueKind == JsonValueKind.True;
        var wantMarks = payload.TryGetProperty("marks", out var mp) && mp.ValueKind == JsonValueKind.True;
        var maxWidth = payload.TryGetProperty("max_width", out var mwp) && mwp.TryGetInt32(out var mw) ? mw : 1100;
        var format = payload.TryGetProperty("format", out var fp) ? (fp.GetString() ?? "jpeg") : "jpeg";

        Rectangle rect;
        IntPtr targetHwnd = IntPtr.Zero;
        string title = "";

        if (!string.IsNullOrWhiteSpace(windowTitle))
        {
            var (hwnd, name) = ui.FocusWindow(windowTitle);
            targetHwnd = hwnd;
            title = name;
            MarkOwnInput();
            await Task.Delay(300);
            Win32Native.GetWindowRect(hwnd, out var wr);
            rect = Rectangle.FromLTRB(wr.Left, wr.Top, wr.Right, wr.Bottom);
        }
        else
        {
            var fg = Win32Native.GetForegroundWindow();
            rect = Screen.FromHandle(fg).Bounds;
        }

        if (rect.Width < 10 || rect.Height < 10)
            throw new InvalidOperationException("窗口太小或已最小化，无法截屏");

        using var bmp = new Bitmap(rect.Width, rect.Height, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            var printed = false;
            if (targetHwnd != IntPtr.Zero)
            {
                var hdc = g.GetHdc();
                try { printed = Win32Native.PrintWindow(targetHwnd, hdc, 2); }
                finally { g.ReleaseHdc(hdc); }
            }
            if (!printed)
            {
                try
                {
                    g.CopyFromScreen(rect.Left, rect.Top, 0, 0, bmp.Size);
                }
                catch (System.ComponentModel.Win32Exception ex)
                {
                    throw new InvalidOperationException($"无法截取屏幕（当前可能处于锁屏、远程桌面已断开或非交互式会话）：{ex.Message}", ex);
                }
            }
        }

        var blank = IsBlank(bmp);
        var sig = ComputeFingerprint(bmp);
        var texts = wantOcr ? await RunWinRtOcrAsync(bmp, rect.Left, rect.Top) : new List<OcrTextBox>();
        var marks = wantMarks ? ui.CollectMarks(targetHwnd != IntPtr.Zero ? targetHwnd : Win32Native.GetForegroundWindow(), rect, texts) : new List<UiMark>();

        using var output = ResizeIfNeeded(bmp, maxWidth);
        if (marks.Count > 0) DrawMarks(output, rect, marks);

        var bytes = EncodeImage(output, format);
        var idleMs = Win32Native.GetIdleMilliseconds();
        var lastOwn = Interlocked.Read(ref _lastOwnInputMs);
        var sinceOwn = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - lastOwn;
        var userActive = lastOwn > 0 && idleMs + 500 < sinceOwn;

        return new
        {
            left = rect.Left,
            top = rect.Top,
            width = rect.Width,
            height = rect.Height,
            image_width = output.Width,
            image_height = output.Height,
            window = title,
            foreground = ui.GetForegroundTitle(),
            windows = ui.ListVisibleWindowTitles(),
            blank,
            sig,
            idle_ms = idleMs,
            locked = Win32Native.IsWorkstationLocked(),
            user_active = userActive,
            marks,
            texts,
            format = format == "jpeg" ? "jpeg" : "png",
            data = Convert.ToBase64String(bytes),
        };
    }

    private static bool IsBlank(Bitmap bmp)
    {
        int same = 0, total = 0;
        int? first = null;
        for (int y = 1; y < 12; y++)
            for (int x = 1; x < 12; x++)
            {
                var px = bmp.GetPixel(bmp.Width * x / 12, bmp.Height * y / 12);
                int v = px.R + px.G + px.B;
                first ??= v;
                if (Math.Abs(v - first.Value) < 12) same++;
                total++;
            }
        return same == total;
    }

    private static string ComputeFingerprint(Bitmap bmp)
    {
        using var small = new Bitmap(32, 18);
        using (var g = Graphics.FromImage(small)) g.DrawImage(bmp, 0, 0, 32, 18);
        var sb = new StringBuilder(32 * 18);
        for (int y = 0; y < 18; y++)
            for (int x = 0; x < 32; x++)
            {
                var px = small.GetPixel(x, y);
                int v = Math.Min(15, (px.R * 3 + px.G * 6 + px.B) / 160);
                sb.Append(v.ToString("x"));
            }
        return sb.ToString();
    }

    private static async Task<List<OcrTextBox>> RunWinRtOcrAsync(Bitmap bmp, int offsetX, int offsetY)
    {
        var list = new List<OcrTextBox>();
        using var ms = new MemoryStream();
        bmp.Save(ms, ImageFormat.Png);
        using var ras = new InMemoryRandomAccessStream();
        using (var writer = new DataWriter(ras.GetOutputStreamAt(0)))
        {
            writer.WriteBytes(ms.ToArray());
            await writer.StoreAsync();
            await writer.FlushAsync();
        }
        ras.Seek(0);
        var decoder = await BitmapDecoder.CreateAsync(ras);
        var sb = await decoder.GetSoftwareBitmapAsync();
        var engine = OcrEngine.TryCreateFromLanguage(new Language("zh-Hans-CN")) ?? OcrEngine.TryCreateFromUserProfileLanguages();
        if (engine == null) return list;

        var res = await engine.RecognizeAsync(sb);
        foreach (var line in res.Lines)
        {
            double l = double.MaxValue, t = double.MaxValue, r = double.MinValue, b = double.MinValue;
            foreach (var w in line.Words)
            {
                var wr = w.BoundingRect;
                l = Math.Min(l, wr.X);
                t = Math.Min(t, wr.Y);
                r = Math.Max(r, wr.X + wr.Width);
                b = Math.Max(b, wr.Y + wr.Height);
            }
            var txt = System.Text.RegularExpressions.Regex.Replace(line.Text, @"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "").Trim();
            if (!string.IsNullOrEmpty(txt))
                list.Add(new OcrTextBox(txt, offsetX + (int)l, offsetY + (int)t, Math.Max(1, (int)(r - l)), Math.Max(1, (int)(b - t))));
        }
        return list;
    }

    private static Bitmap ResizeIfNeeded(Bitmap bmp, int maxWidth)
    {
        if (maxWidth <= 0 || bmp.Width <= maxWidth) return (Bitmap)bmp.Clone();
        int nh = (int)((double)bmp.Height * maxWidth / bmp.Width);
        var dst = new Bitmap(maxWidth, nh);
        using var g = Graphics.FromImage(dst);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.DrawImage(bmp, 0, 0, maxWidth, nh);
        return dst;
    }

    private static void DrawMarks(Bitmap img, Rectangle screenRect, List<UiMark> marks)
    {
        float f = (float)img.Width / Math.Max(1, screenRect.Width);
        using var g = Graphics.FromImage(img);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using var penCtrl = new Pen(Color.FromArgb(230, 220, 38, 38), 2);
        using var bgCtrl = new SolidBrush(Color.FromArgb(235, 220, 38, 38));
        using var penText = new Pen(Color.FromArgb(220, 37, 99, 235), 1.5f);
        using var bgText = new SolidBrush(Color.FromArgb(235, 37, 99, 235));
        using var font = new Font("Arial", 10, FontStyle.Bold, GraphicsUnit.Pixel);
        foreach (var m in marks)
        {
            float x = (m.left - screenRect.Left) * f;
            float y = (m.top - screenRect.Top) * f;
            bool isText = m.type == "Text";
            g.DrawRectangle(isText ? penText : penCtrl, x, y, m.width * f, m.height * f);
            var label = m.id.ToString();
            var sz = g.MeasureString(label, font);
            var ly = Math.Max(0, y - sz.Height);
            g.FillRectangle(isText ? bgText : bgCtrl, x, ly, sz.Width, sz.Height);
            g.DrawString(label, font, Brushes.White, x, ly);
        }
    }

    private static byte[] EncodeImage(Bitmap img, string format)
    {
        using var ms = new MemoryStream();
        if (format == "jpeg")
        {
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
            using var ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 82L);
            img.Save(ms, codec, ep);
        }
        else
        {
            img.Save(ms, ImageFormat.Png);
        }
        return ms.ToArray();
    }
}

internal sealed record OcrTextBox(string text, int left, int top, int width, int height);
internal sealed record UiMark(int id, string name, string type, int left, int top, int width, int height);
