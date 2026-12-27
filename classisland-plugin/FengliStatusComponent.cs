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
/// 主界面组件：仅显示连接状态。点击状态尝试启动枫连。
/// </summary>
[ComponentInfo(
    "8A4E2C61-9D7B-4F3E-A816-2C0D5E7B9F43",
    "枫连设备状态",
    "\uE930",
    "显示枫连连接状态，点击可启动枫连"
)]
public class FengliStatusComponent : ComponentBase
{
    private readonly Border statusDot;
    private readonly TextBlock statusText;
    private LocalBridgeClient? client;

    public FengliStatusComponent()
    {
        statusDot = new Border
        {
            Width = 8,
            Height = 8,
            CornerRadius = new CornerRadius(4),
            Background = BridgeVisuals.IdleBrush,
            VerticalAlignment = VerticalAlignment.Center
        };
        statusText = new TextBlock
        {
            Text = "未运行",
            FontSize = 12,
            Opacity = 0.75,
            VerticalAlignment = VerticalAlignment.Center
        };
        var row = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 6,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(4, 2),
            Cursor = new Cursor(StandardCursorType.Hand)
        };
        ToolTip.SetTip(row, "点击启动枫连");
        row.PointerPressed += OnStatusPressed;
        row.Children.Add(statusDot);
        row.Children.Add(statusText);
        Content = row;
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

    private async void OnStatusPressed(object? sender, PointerPressedEventArgs e)
    {
        e.Handled = true;
        if (client == null) return;
        if (client.Current.State is BridgeState.Offline or BridgeState.Unauthorized)
        {
            client.LaunchApp();
            return;
        }
        // 已连接/等待时点击：生成新连接码（终态后恢复可用）
        await client.RefreshCodeAsync();
    }

    private void Render(BridgeSnapshot snapshot)
    {
        statusText.Text = BridgeVisuals.StatusLabel(snapshot);
        var waitingWithState = snapshot.State == BridgeState.Waiting &&
                               snapshot.CodeState is not (BridgeCodeState.Pending or BridgeCodeState.None);
        statusDot.Background = waitingWithState
            ? BridgeVisuals.CodeStateBrush(snapshot.CodeState)
            : BridgeVisuals.StatusBrush(snapshot.State);
        var tip = snapshot.State is BridgeState.Offline or BridgeState.Unauthorized
            ? "点击启动枫连"
            : "点击生成新的连接码";
        if (snapshot.LastPairResult is { } last)
        {
            var detail = last.FailReason is { Length: > 0 } reason ? $"（{reason}）" : string.Empty;
            tip += $"\n最近连接：{last.Result}{detail}";
        }
        ToolTip.SetTip(statusText, tip);
    }
}
