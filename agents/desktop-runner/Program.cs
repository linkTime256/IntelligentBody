using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace DesktopRunner;

internal static class Program
{
    private const string Version = "2.0.0-dotnet";

    [STAThread]
    private static async Task Main(string[] args)
    {
        Win32Native.EnablePerMonitorDpi();
        var map = ParseArgs(args);
        var server = (map.GetValueOrDefault("server") ?? Environment.GetEnvironmentVariable("ZQ_SERVER") ?? "").TrimEnd('/');
        var token = map.GetValueOrDefault("token") ?? Environment.GetEnvironmentVariable("ZQ_NODE_TOKEN") ?? "";
        var allow = (map.GetValueOrDefault("allow") ?? "http,ui,file,screenshot").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        if (string.IsNullOrWhiteSpace(server) || string.IsNullOrWhiteSpace(token))
        {
            Console.Error.WriteLine("用法：ZhinengQuti.DesktopRunner.exe --server https://平台地址 --token zqn_xxx [--allow http,ui,file,screenshot]");
            Environment.Exit(1);
        }

        var agentAllow = new List<string>();
        if (allow.Contains("http")) agentAllow.Add("http");
        if (allow.Contains("ui")) agentAllow.Add("ui");
        if (allow.Contains("screenshot")) agentAllow.Add("screenshot");
        if (allow.Contains("file")) { agentAllow.Add("file_get"); agentAllow.Add("file_put"); }

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(45) };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var ui = new UiService();
        var screen = new ScreenService();

        Console.WriteLine($"智能躯体原生桌面端 v{Version} 已启动，正在连接 {server}");
        int backoffMs = 1000;

        while (true)
        {
            try
            {
                var pollBody = JsonSerializer.Serialize(new
                {
                    hostname = Environment.MachineName,
                    platform = $"win32-{Environment.OSVersion.Version}",
                    version = Version,
                    agent_allow = agentAllow,
                });
                using var res = await http.PostAsync($"{server}/api/node-agent/poll", new StringContent(pollBody, Encoding.UTF8, "application/json"));
                if ((int)res.StatusCode == 401)
                {
                    Console.Error.WriteLine("节点令牌无效，请在平台重新复制启动参数");
                    Environment.Exit(1);
                }
                if ((int)res.StatusCode == 204) { backoffMs = 1000; continue; }
                res.EnsureSuccessStatusCode();
                backoffMs = 1000;

                using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
                var root = doc.RootElement;
                var jobId = root.GetProperty("id").GetString()!;
                var kind = root.GetProperty("kind").GetString()!;
                var payload = root.GetProperty("payload");

                bool ok = true;
                object result;
                try
                {
                    if (!agentAllow.Contains(kind)) throw new InvalidOperationException($"本机未允许「{kind}」能力");
                    result = kind switch
                    {
                        "screenshot" => await screen.CaptureAsync(payload, ui),
                        "ui" => ui.ExecuteSteps(payload, screen),
                        _ => throw new NotSupportedException($"原生桌面端暂未启用作业类型：{kind}"),
                    };
                }
                catch (Exception ex)
                {
                    ok = false;
                    result = new { error = ex.Message };
                }

                var reply = JsonSerializer.Serialize(new { job_id = jobId, ok, result });
                await http.PostAsync($"{server}/api/node-agent/result", new StringContent(reply, Encoding.UTF8, "application/json"));
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[{DateTime.Now:HH:mm:ss}] 连接异常：{ex.Message}，{backoffMs / 1000} 秒后重试");
                await Task.Delay(backoffMs);
                backoffMs = Math.Min(backoffMs * 2, 30_000);
            }
        }
    }

    private static Dictionary<string, string> ParseArgs(string[] args)
    {
        var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i].StartsWith("--") && i + 1 < args.Length && !args[i + 1].StartsWith("--"))
                d[args[i][2..]] = args[++i];
        }
        return d;
    }
}
