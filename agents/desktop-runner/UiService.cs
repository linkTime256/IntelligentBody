using System.Diagnostics;
using System.Drawing;
using System.Text.Json;
using System.Windows.Forms;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;

namespace DesktopRunner;

internal sealed class UiService : IDisposable
{
    private readonly UIA3Automation _uia = new();

    public void Dispose() => _uia.Dispose();

    public List<string> ListVisibleWindowTitles()
    {
        var desktop = _uia.GetDesktop();
        var list = new List<string>();
        foreach (var child in desktop.FindAllChildren())
        {
            try
            {
                var name = child.Name;
                var hwnd = child.Properties.NativeWindowHandle.ValueOrDefault;
                if (!string.IsNullOrWhiteSpace(name) && hwnd != IntPtr.Zero && Win32Native.IsWindowVisible(hwnd))
                    list.Add(name);
            }
            catch { }
        }
        return list;
    }

    public string GetForegroundTitle()
    {
        try
        {
            var fg = Win32Native.GetForegroundWindow();
            return fg == IntPtr.Zero ? "" : (_uia.FromHandle(fg)?.Name ?? "");
        }
        catch { return ""; }
    }

    public (IntPtr hwnd, string title) FocusWindow(string titleQuery)
    {
        var desktop = _uia.GetDesktop();
        AutomationElement? best = null;
        foreach (var child in desktop.FindAllChildren())
        {
            try
            {
                var name = child.Name ?? "";
                var hwnd = child.Properties.NativeWindowHandle.ValueOrDefault;
                if (hwnd == IntPtr.Zero || !Win32Native.IsWindowVisible(hwnd)) continue;
                if (name.Equals(titleQuery, StringComparison.OrdinalIgnoreCase)) { best = child; break; }
                if (best == null && name.Contains(titleQuery, StringComparison.OrdinalIgnoreCase)) best = child;
            }
            catch { }
        }
        if (best == null) throw new InvalidOperationException($"没有找到标题包含「{titleQuery}」的可见窗口");
        var h = best.Properties.NativeWindowHandle.Value;
        if (Win32Native.IsIconic(h)) Win32Native.ShowWindow(h, 9);
        Win32Native.keybd_event(0x12, 0, 0, 0);
        Win32Native.keybd_event(0x12, 0, 2, 0);
        Win32Native.BringWindowToTop(h);
        Win32Native.SetForegroundWindow(h);
        Thread.Sleep(250);
        return (h, best.Name ?? titleQuery);
    }

    public List<UiMark> CollectMarks(IntPtr hwnd, Rectangle rect, List<OcrTextBox> texts)
    {
        var marks = new List<UiMark>();
        var seen = new HashSet<string>();
        var allowed = new HashSet<ControlType>
        {
            ControlType.Button, ControlType.Edit, ControlType.ComboBox, ControlType.ListItem,
            ControlType.MenuItem, ControlType.TabItem, ControlType.Hyperlink, ControlType.CheckBox,
            ControlType.RadioButton, ControlType.TreeItem, ControlType.DataItem, ControlType.SplitButton, ControlType.Document
        };
        try
        {
            var root = _uia.FromHandle(hwnd);
            var sw = Stopwatch.StartNew();
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            int visited = 0;
            while (queue.Count > 0 && visited < 1200 && sw.ElapsedMilliseconds < 2000 && marks.Count < 60)
            {
                var cur = queue.Dequeue();
                visited++;
                foreach (var child in cur.FindAllChildren())
                {
                    if (marks.Count >= 60) break;
                    try
                    {
                        var b = child.BoundingRectangle;
                        var ct = child.ControlType;
                        if (allowed.Contains(ct) && !child.IsOffscreen && b.Width >= 6 && b.Height >= 6 &&
                            b.Left >= rect.Left - 2 && b.Top >= rect.Top - 2 && b.Right <= rect.Right + 2 && b.Bottom <= rect.Bottom + 2)
                        {
                            var key = $"{(int)b.Left},{(int)b.Top},{(int)b.Width},{(int)b.Height}";
                            if (seen.Add(key))
                            {
                                var nm = (child.Name ?? "").Trim();
                                if (nm.Length > 40) nm = nm[..40];
                                marks.Add(new UiMark(marks.Count + 1, nm, ct.ToString(), (int)b.Left, (int)b.Top, (int)b.Width, (int)b.Height));
                            }
                        }
                        queue.Enqueue(child);
                    }
                    catch { }
                }
            }
        }
        catch { }

        foreach (var t in texts)
        {
            if (marks.Count >= 120) break;
            var nm = t.text.Length > 40 ? t.text[..40] : t.text;
            marks.Add(new UiMark(marks.Count + 1, nm, "Text", t.left, t.top, t.width, t.height));
        }
        return marks;
    }

    public object ExecuteSteps(JsonElement payload, ScreenService screen)
    {
        var results = new List<object>();
        if (!payload.TryGetProperty("steps", out var stepsEl) || stepsEl.ValueKind != JsonValueKind.Array)
            return new { steps = results };

        foreach (var s in stepsEl.EnumerateArray())
        {
            var act = s.TryGetProperty("do", out var d) ? (d.GetString() ?? "") : "";
            try
            {
                switch (act)
                {
                    case "banner":
                        results.Add("原生桌面端已记录状态提示");
                        break;
                    case "windows":
                        results.Add(ListVisibleWindowTitles().Select(t => new { title = t }).ToList());
                        break;
                    case "focus":
                        FocusWindow(s.GetProperty("window").GetString() ?? "");
                        results.Add("已切换到窗口");
                        break;
                    case "sleep":
                        Thread.Sleep(Math.Clamp(s.TryGetProperty("ms", out var ms) ? ms.GetInt32() : 500, 50, 10_000));
                        results.Add("已等待");
                        break;
                    case "click_at":
                        {
                            int x = s.GetProperty("x").GetInt32();
                            int y = s.GetProperty("y").GetInt32();
                            bool right = s.TryGetProperty("button", out var b) && b.GetString() == "right";
                            int times = s.TryGetProperty("double", out var dbl) && dbl.ValueKind == JsonValueKind.True ? 2 : 1;
                            Win32Native.SetCursorPos(x, y);
                            Thread.Sleep(60);
                            int down = right ? 8 : 2, up = right ? 16 : 4;
                            for (int i = 0; i < times; i++)
                            {
                                Win32Native.mouse_event(down, 0, 0, 0, 0);
                                Win32Native.mouse_event(up, 0, 0, 0, 0);
                                Thread.Sleep(60);
                            }
                            screen.MarkOwnInput();
                            results.Add($"已点击位置（{x}, {y}）");
                            break;
                        }
                    case "type_text":
                        {
                            AssertForeground(s);
                            var text = s.GetProperty("text").GetString() ?? "";
                            RunOnSta(() =>
                            {
                                Clipboard.SetText(text);
                                Thread.Sleep(60);
                                SendKeys.SendWait("^v");
                            });
                            Thread.Sleep(200);
                            screen.MarkOwnInput();
                            results.Add($"已输入「{text}」");
                            break;
                        }
                    case "keys":
                        {
                            AssertForeground(s);
                            var keys = s.GetProperty("keys").GetString() ?? "";
                            RunOnSta(() => SendKeys.SendWait(keys));
                            Thread.Sleep(200);
                            screen.MarkOwnInput();
                            results.Add("已按键");
                            break;
                        }
                    default:
                        throw new NotSupportedException($"暂不支持动作：{act}");
                }
            }
            catch (Exception ex)
            {
                results.Add(new { error = ex.Message, step = act });
                break;
            }
        }
        return new { steps = results };
    }

    private void AssertForeground(JsonElement step)
    {
        if (!step.TryGetProperty("expect_foreground", out var ef)) return;
        var want = ef.GetString();
        if (string.IsNullOrWhiteSpace(want)) return;
        var cur = GetForegroundTitle();
        if (!cur.Contains(want, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"前台窗口变成了「{cur}」，不是「{want}」，为防误操作已停止");
    }

    private static void RunOnSta(Action action)
    {
        Exception? err = null;
        var t = new Thread(() =>
        {
            try { action(); }
            catch (Exception ex) { err = ex; }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join(15_000);
        if (err != null) throw err;
    }
}
