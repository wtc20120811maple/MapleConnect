using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using ClassIsland.Core.Abstractions.Controls;
using ClassIsland.Core.Attributes;

namespace FengliClassIsland;

/// <summary>
/// 主界面组件：仅显示连接码。点击连接码刷新。
/// </summary>
[ComponentInfo(
    "6F1D3B9A-2C4E-4A87-9E31-5B8C0D7F2A64",
    "枫连连接码",
    "\uE8D7",
    "显示枫连连接码与剩余有效期，点击可刷新"
)]
public class FengliCodeComponent : ComponentBase
{
    private readonly TextBlock codeText;
    private LocalBridgeClient? client;
    private bool refreshing;

    public FengliCodeComponent()
    {
        codeText = new TextBlock
        {
            Text = "连接码 ------ 未运行",
            FontSize = 14,
            FontWeight = FontWeight.SemiBold,
            TextWrapping = TextWrapping.NoWrap,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(6, 2),
            Cursor = new Cursor(StandardCursorType.Hand)
        };
        ToolTip.SetTip(codeText, "点击刷新连接码");
        codeText.PointerPressed += OnCodePressed;
        Content = codeText;
    }

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        client = LocalBridgeClient.Shared;
        if (client != null)
        {
            client.Updated += OnBridgeUpdated;
            Render(client.Current);
        }
    }

    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        if (client != null)
        {
            client.Updated -= OnBridgeUpdated;
            client = null;
        }
        base.OnDetachedFromVisualTree(e);
    }

    private void OnBridgeUpdated(object? sender, BridgeSnapshot snapshot)
    {
        Dispatcher.UIThread.Post(() => Render(snapshot));
    }

    private async void OnCodePressed(object? sender, PointerPressedEventArgs e)
    {
        e.Handled = true;
        if (refreshing) return;
        refreshing = true;
        codeText.Opacity = 0.4;
        try
        {
            if (client != null) await client.RefreshCodeAsync();
        }
        finally
        {
            refreshing = false;
            codeText.Opacity = 1;
        }
    }

    private void Render(BridgeSnapshot snapshot)
    {
        codeText.Text = FormatLine(snapshot);
        // 状态色：有待使用码时沿用主题前景色；终态用对应颜色提示
        if (string.IsNullOrEmpty(snapshot.Code))
        {
            codeText.Foreground = BridgeVisuals.CodeStateBrush(
                snapshot.State == BridgeState.Disabled ? BridgeCodeState.Disabled : snapshot.CodeState
            );
        }
        else
        {
            codeText.ClearValue(TextBlock.ForegroundProperty);
        }
        ToolTip.SetTip(codeText, BuildTip(snapshot));
    }

    private static string BuildTip(BridgeSnapshot snapshot)
    {
        var tip = snapshot.State == BridgeState.Disabled
            ? "请先在枫连设置中启用连接码组件"
            : "点击生成新的连接码";
        if (snapshot.LastPairResult is { } last)
        {
            var resultLabel = last.Result switch
            {
                "success" => "配对成功",
                "binding_mismatch" => "绑定不匹配",
                "used" => "连接码已使用",
                "expired" => "连接码已过期",
                "revoked" => "连接码已作废",
                "bad_code" => "连接码错误",
                "denied" => "已拒绝",
                "busy" => "正在被其他设备使用",
                "locked" => "尝试过多已锁定",
                "rate_limited" => "绑定失败过多",
                _ => last.Result
            };
            var detail = last.FailReason is { Length: > 0 } reason ? $"（{reason}）" : string.Empty;
            var who = string.IsNullOrEmpty(last.DeviceNameMasked) ? string.Empty : $" {last.DeviceNameMasked}";
            var when = last.At is { } at ? $" {at.ToLocalTime():HH:mm}" : string.Empty;
            tip += $"\n最近：{resultLabel}{detail}{who}{when}";
        }
        if (snapshot.PermSummary is { Count: > 0 })
        {
            tip += $"\n权限：{BridgeVisuals.PermLabel(snapshot.PermSummary)}";
        }
        if (snapshot.LastKick is { Code.Length: > 0 } kick && IsRecent(kick.At))
        {
            var who = string.IsNullOrEmpty(kick.DeviceNameMasked) ? string.Empty : $" {kick.DeviceNameMasked}";
            tip += $"\n最近断开：{KickLabel(kick.Code)}{who}（{kick.Reason}）";
        }
        return tip;
    }

    private static bool IsRecent(DateTimeOffset? at)
    {
        return at is { } t && DateTimeOffset.Now - t < TimeSpan.FromMinutes(10);
    }

    /// <summary>session.kick.code → 教师可读文案</summary>
    private static string KickLabel(string code)
    {
        return code switch
        {
            "perm_revoked" => "临时授权已撤销",
            "code_revoked" => "连接码已作废",
            "security_violation" => "安全校验失败",
            _ => "电脑已断开连接"
        };
    }

    /// <summary>
    /// 格式：待使用时显示「连接码 CCC CCC 剩余T分钟有效期」；
    /// 终态显示状态文案（不显示倒计时进度条，符合需求一）。
    /// </summary>
    private static string FormatLine(BridgeSnapshot snapshot)
    {
        if (snapshot.State == BridgeState.Disabled) return "连接码 ------ 未启用";
        if (snapshot.State == BridgeState.Unauthorized) return "连接码 ------ 授权失败";
        if (snapshot.State == BridgeState.Offline) return "连接码 ------ 未运行";

        if (!string.IsNullOrEmpty(snapshot.Code))
        {
            var code = snapshot.Code!.Replace(" ", string.Empty);
            var shown = code.Length == 6 ? $"{code[..3]} {code[3..]}" : code;
            var minutes = 0;
            if (snapshot.ExpiresAt is { } expiresAt)
            {
                minutes = (int)Math.Ceiling(Math.Max(0, (expiresAt - DateTimeOffset.Now).TotalMinutes));
            }
            return minutes > 0 ? $"连接码 {shown} 剩余{minutes}分钟有效期" : $"连接码 {shown} 剩余不足1分钟";
        }

        if (snapshot.LastKick is { Code.Length: > 0 } kick && IsRecent(kick.At))
        {
            return kick.Code switch
            {
                "perm_revoked" => "连接码 授权已撤销 · 点击重新配对",
                "code_revoked" => "连接码 已作废 · 点击生成新码",
                "security_violation" => "连接码 安全校验失败 · 点击重试",
                _ => $"连接码 已断开 · 点击生成新码"
            };
        }

        var label = BridgeVisuals.CodeStateLabel(snapshot.CodeState);
        return snapshot.CodeState switch
        {
            BridgeCodeState.Used => $"连接码 已使用 · 点击生成新码",
            BridgeCodeState.Expired => $"连接码 已过期 · 点击生成新码",
            BridgeCodeState.Revoked => $"连接码 已作废 · 点击生成新码",
            BridgeCodeState.BindingMismatch => $"连接码 绑定不匹配 · 点击重试",
            BridgeCodeState.Failed => $"连接码 连接失败 · 点击重试",
            BridgeCodeState.Pending => "连接码 ------ 正在获取",
            _ => $"连接码 ------ {label}"
        };
    }
}
