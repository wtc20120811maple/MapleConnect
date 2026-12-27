using Avalonia.Media;

namespace FengliClassIsland;

internal static class BridgeVisuals
{
    public static readonly IBrush ConnectedBrush = new SolidColorBrush(Color.Parse("#34A853"));
    public static readonly IBrush WaitingBrush = new SolidColorBrush(Color.Parse("#F9AB00"));
    public static readonly IBrush WarningBrush = new SolidColorBrush(Color.Parse("#E65100"));
    public static readonly IBrush ErrorBrush = new SolidColorBrush(Color.Parse("#D93025"));
    public static readonly IBrush IdleBrush = new SolidColorBrush(Color.Parse("#9AA0A6"));

    public static string StatusLabel(BridgeSnapshot snapshot)
    {
        var baseLabel = snapshot.State switch
        {
            BridgeState.Connected => snapshot.ConnectedDevices == 1 ? "已连接 1 台" : $"已连接 {snapshot.ConnectedDevices} 台",
            BridgeState.Waiting => "等待连接",
            BridgeState.Disabled => "未启用",
            BridgeState.Unauthorized => "授权失败",
            _ => "未运行"
        };
        if (snapshot.State == BridgeState.Waiting && snapshot.CodeState != BridgeCodeState.Pending &&
            snapshot.CodeState != BridgeCodeState.None)
        {
            return $"{baseLabel} · {CodeStateLabel(snapshot.CodeState)}";
        }
        return baseLabel;
    }

    /// <summary>连接码六态中文标签（插件不显示进度条，只显示状态文本）</summary>
    public static string CodeStateLabel(string codeState)
    {
        return codeState switch
        {
            BridgeCodeState.Pending => "待使用",
            BridgeCodeState.Used => "已使用",
            BridgeCodeState.Expired => "已过期",
            BridgeCodeState.Revoked => "已作废",
            BridgeCodeState.BindingMismatch => "绑定不匹配",
            BridgeCodeState.Failed => "连接失败",
            BridgeCodeState.Disabled => "未启用",
            _ => "无可用码"
        };
    }

    public static IBrush CodeStateBrush(string codeState)
    {
        return codeState switch
        {
            BridgeCodeState.Pending => ConnectedBrush,
            BridgeCodeState.Used => IdleBrush,
            BridgeCodeState.Expired => WaitingBrush,
            BridgeCodeState.BindingMismatch => WarningBrush,
            BridgeCodeState.Revoked => ErrorBrush,
            BridgeCodeState.Failed => ErrorBrush,
            _ => IdleBrush
        };
    }

    public static readonly IBrush WarningBrush = new SolidColorBrush(Color.Parse("#E65100"));

    /// <summary>权限摘要（能力 ID → 中文）；预留能力显式标注未实现</summary>
    public static string PermLabel(IReadOnlyList<string>? perms)
    {
        if (perms == null || perms.Count == 0) return "完整权限";
        var parts = new List<string>();
        foreach (var item in perms)
        {
            parts.Add(item switch
            {
                "status.view" => "查看状态",
                "screen.cast" => "投屏",
                "remote.input" => "远控",
                "file.transfer" => "文件",
                "clipboard" => "剪贴板(未实现)",
                "cli" => "CLI(未实现)",
                _ => item
            });
        }
        return string.Join("、", parts);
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
