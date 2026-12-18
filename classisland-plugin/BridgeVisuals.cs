using Avalonia.Media;

namespace FengliClassIsland;

internal static class BridgeVisuals
{
    public static readonly IBrush ConnectedBrush = new SolidColorBrush(Color.Parse("#34A853"));
    public static readonly IBrush WaitingBrush = new SolidColorBrush(Color.Parse("#F9AB00"));
    public static readonly IBrush ErrorBrush = new SolidColorBrush(Color.Parse("#D93025"));
    public static readonly IBrush IdleBrush = new SolidColorBrush(Color.Parse("#9AA0A6"));

    public static string StatusLabel(BridgeSnapshot snapshot)
    {
        return snapshot.State switch
        {
            BridgeState.Connected => snapshot.ConnectedDevices == 1 ? "已连接 1 台" : $"已连接 {snapshot.ConnectedDevices} 台",
            BridgeState.Waiting => "等待连接",
            BridgeState.Disabled => "未启用",
            BridgeState.Unauthorized => "授权失败",
            _ => "未运行"
        };
    }

    public static IBrush StatusBrush(BridgeState state)
    {
        return state switch
        {
            BridgeState.Connected => ConnectedBrush,
            BridgeState.Waiting => WaitingBrush,
            BridgeState.Unauthorized => ErrorBrush,
            _ => IdleBrush
        };
    }
}
