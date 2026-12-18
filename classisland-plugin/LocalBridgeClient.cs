using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Hosting;

namespace FengliClassIsland;

public enum BridgeState
{
    Offline,
    Unauthorized,
    Disabled,
    Waiting,
    Connected
}

public sealed record BridgeSnapshot(
    BridgeState State,
    string? Code,
    DateTimeOffset? ExpiresAt,
    int ConnectedDevices
)
{
    public static readonly BridgeSnapshot Offline = new(BridgeState.Offline, null, null, 0);
    public static readonly BridgeSnapshot Unauthorized = new(BridgeState.Unauthorized, null, null, 0);
}

/// <summary>
/// 读取枫连 LocalBridge（127.0.0.1，令牌见 localbridge.json）的只读状态客户端。
/// </summary>
public sealed class LocalBridgeClient : IHostedService, IDisposable
{
    private sealed record BridgeConfig(int Port, string Token, string? ExePath);

    public static LocalBridgeClient? Shared { get; internal set; }

    private readonly HttpClient http;
    private readonly object gate = new();
    private CancellationTokenSource? cts;
    private Task? loop;
    private BridgeSnapshot current = BridgeSnapshot.Offline;
    private volatile string? exePath;

    public event EventHandler<BridgeSnapshot>? Updated;

    public LocalBridgeClient()
    {
        http = new HttpClient(new HttpClientHandler { UseProxy = false })
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public BridgeSnapshot Current
    {
        get
        {
            lock (gate) return current;
        }
    }

    private static string ConfigPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Fengli",
        "localbridge.json");

    public Task StartAsync(CancellationToken cancellationToken)
    {
        cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        loop = Task.Run(() => RunAsync(cts.Token));
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        cts?.Cancel();
        if (loop != null)
        {
            try
            {
                await loop.WaitAsync(cancellationToken);
            }
            catch (Exception)
            {
                // 停止过程中的取消/超时无需处理
            }
        }
    }

    /// <summary>点击连接码：通过 LocalBridge 申请刷新连接码。</summary>
    public async Task RefreshCodeAsync()
    {
        var cfg = ReadConfig();
        if (cfg == null)
        {
            Publish(BridgeSnapshot.Offline);
            return;
        }
        try
        {
            using var getCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var get = Authorized(HttpMethod.Get, cfg, "/v1/pairing-code");
            using var res = await http.SendAsync(get, getCts.Token);
            if (res.StatusCode == HttpStatusCode.Unauthorized)
            {
                Publish(BridgeSnapshot.Unauthorized);
                return;
            }
            if (!res.IsSuccessStatusCode) return;
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(getCts.Token));
            var root = doc.RootElement;
            if (!root.TryGetProperty("enabled", out var en) || en.ValueKind != JsonValueKind.True)
            {
                Publish(Current with { State = BridgeState.Disabled, Code = null });
                return;
            }
            var nonce = root.TryGetProperty("refreshNonce", out var n) ? n.GetString() : null;
            if (string.IsNullOrEmpty(nonce)) return;
            using var postCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var post = Authorized(HttpMethod.Post, cfg, "/v1/pairing-code/refresh");
            post.Headers.Add("X-Fengli-Csrf", nonce);
            post.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var postRes = await http.SendAsync(post, postCts.Token);
            if (!postRes.IsSuccessStatusCode) return;
            await FetchStatusAsync(cfg, postCts.Token);
        }
        catch (Exception)
        {
            // 刷新失败时保留当前状态，等待 SSE 推送
        }
    }

    /// <summary>点击连接状态：枫连未运行时尝试启动枫连。</summary>
    public void LaunchApp()
    {
        var exe = exePath ?? ReadConfig()?.ExePath;
        if (string.IsNullOrEmpty(exe) || !File.Exists(exe)) return;
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = exe,
                UseShellExecute = true,
                WorkingDirectory = Path.GetDirectoryName(exe) ?? AppContext.BaseDirectory
            });
        }
        catch (Exception)
        {
            // 启动失败时保持原状态
        }
    }

    private async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var cfg = ReadConfig();
                if (cfg == null)
                {
                    Publish(BridgeSnapshot.Offline);
                    await Task.Delay(3000, ct);
                    continue;
                }
                exePath = cfg.ExePath;
                if (!await FetchStatusAsync(cfg, ct))
                {
                    await Task.Delay(3000, ct);
                    continue;
                }
                await StreamEventsAsync(cfg, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception)
            {
                Publish(BridgeSnapshot.Offline);
            }
            try
            {
                await Task.Delay(2000, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    private async Task<bool> FetchStatusAsync(BridgeConfig cfg, CancellationToken ct)
    {
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(4));
            using var req = Authorized(HttpMethod.Get, cfg, "/v1/status");
            using var res = await http.SendAsync(req, timeout.Token);
            if (res.StatusCode == HttpStatusCode.Unauthorized)
            {
                Publish(BridgeSnapshot.Unauthorized);
                return false;
            }
            if (!res.IsSuccessStatusCode)
            {
                Publish(BridgeSnapshot.Offline);
                return false;
            }
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(timeout.Token));
            Publish(FromStatus(doc.RootElement));
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception)
        {
            Publish(BridgeSnapshot.Offline);
            return false;
        }
    }

    private async Task StreamEventsAsync(BridgeConfig cfg, CancellationToken ct)
    {
        using var connect = CancellationTokenSource.CreateLinkedTokenSource(ct);
        connect.CancelAfter(TimeSpan.FromSeconds(8));
        using var req = Authorized(HttpMethod.Get, cfg, "/v1/events");
        req.Headers.Accept.ParseAdd("text/event-stream");
        using var res = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, connect.Token);
        if (res.StatusCode == HttpStatusCode.Unauthorized)
        {
            Publish(BridgeSnapshot.Unauthorized);
            return;
        }
        if (!res.IsSuccessStatusCode) return;
        await using var stream = await res.Content.ReadAsStreamAsync(ct);
        using var reader = new StreamReader(stream);
        while (!ct.IsCancellationRequested)
        {
            var line = await reader.ReadLineAsync(ct);
            if (line == null) return;
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var json = line[5..].Trim();
            if (json.Length == 0) continue;
            try
            {
                using var doc = JsonDocument.Parse(json);
                Publish(FromStatus(doc.RootElement));
            }
            catch (JsonException)
            {
                // 忽略无法解析的事件
            }
        }
    }

    private static BridgeSnapshot FromStatus(JsonElement root)
    {
        var enabled = root.TryGetProperty("componentEnabled", out var ce) && ce.ValueKind == JsonValueKind.True;
        var connected = 0;
        if (root.TryGetProperty("connectedDevices", out var cd) && cd.TryGetInt32(out var n)) connected = n;
        string? code = null;
        if (root.TryGetProperty("pairingCode", out var pc) && pc.ValueKind == JsonValueKind.String) code = pc.GetString();
        DateTimeOffset? expires = null;
        if (root.TryGetProperty("expiresAt", out var ea) && ea.ValueKind == JsonValueKind.String &&
            DateTimeOffset.TryParse(ea.GetString(), out var parsed))
        {
            expires = parsed;
        }
        var state = !enabled
            ? BridgeState.Disabled
            : connected > 0
                ? BridgeState.Connected
                : BridgeState.Waiting;
        return new BridgeSnapshot(state, enabled ? code : null, expires, connected);
    }

    private static HttpRequestMessage Authorized(HttpMethod method, BridgeConfig cfg, string path)
    {
        var req = new HttpRequestMessage(method, $"http://127.0.0.1:{cfg.Port}{path}");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", cfg.Token);
        return req;
    }

    private void Publish(BridgeSnapshot snapshot)
    {
        lock (gate) current = snapshot;
        Updated?.Invoke(this, snapshot);
    }

    private static BridgeConfig? ReadConfig()
    {
        try
        {
            if (!File.Exists(ConfigPath)) return null;
            using var stream = new FileStream(ConfigPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var doc = JsonDocument.Parse(stream);
            var root = doc.RootElement;
            if (root.TryGetProperty("service", out var svc) &&
                !string.Equals(svc.GetString(), "fengli-localbridge", StringComparison.Ordinal))
            {
                return null;
            }
            var port = 0;
            if (root.TryGetProperty("port", out var p)) p.TryGetInt32(out port);
            var token = root.TryGetProperty("token", out var t) ? t.GetString() : null;
            var exe = root.TryGetProperty("exePath", out var e) ? e.GetString() : null;
            if (port <= 0 || string.IsNullOrEmpty(token)) return null;
            return new BridgeConfig(port, token!, exe);
        }
        catch (Exception)
        {
            return null;
        }
    }

    public void Dispose()
    {
        try
        {
            cts?.Cancel();
        }
        catch (Exception)
        {
            // ignore
        }
        http.Dispose();
        cts?.Dispose();
    }
}
