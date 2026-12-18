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
        ToolTip.SetTip(
            codeText,
            snapshot.State == BridgeState.Disabled ? "请先在枫连设置中启用连接码组件" : "点击刷新连接码"
        );
    }

    /// <summary>格式：连接码 CCC CCC 剩余T分钟有效期</summary>
    private static string FormatLine(BridgeSnapshot snapshot)
    {
        if (snapshot.State == BridgeState.Disabled) return "连接码 ------ 未启用";
        if (snapshot.State == BridgeState.Unauthorized) return "连接码 ------ 授权失败";
        if (string.IsNullOrEmpty(snapshot.Code)) return "连接码 ------ 未运行";
        var code = snapshot.Code.Replace(" ", string.Empty);
        var shown = code.Length == 6 ? $"{code[..3]} {code[3..]}" : code;
        var minutes = 0;
        if (snapshot.ExpiresAt is { } expiresAt)
        {
            minutes = (int)Math.Ceiling(Math.Max(0, (expiresAt - DateTimeOffset.Now).TotalMinutes));
        }
        return minutes > 0 ? $"连接码 {shown} 剩余{minutes}分钟有效期" : $"连接码 {shown}";
    }
}
