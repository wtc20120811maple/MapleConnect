using ClassIsland.Core.Abstractions;
using ClassIsland.Core.Attributes;
using ClassIsland.Core.Extensions.Registry;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace FengliClassIsland;

[PluginEntrance]
public class Plugin : PluginBase
{
    public override void Initialize(HostBuilderContext context, IServiceCollection services)
    {
        var client = new LocalBridgeClient();
        LocalBridgeClient.Shared = client;
        services.AddSingleton(client);
        services.AddHostedService(_ => client);
        services.AddComponent<FengliCodeComponent>();
        services.AddComponent<FengliStatusComponent>();
    }
}
