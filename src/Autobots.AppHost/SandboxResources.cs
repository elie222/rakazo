using Aspire.Hosting.ApplicationModel;
using Microsoft.Extensions.DependencyInjection;

namespace Autobots.AppHost;

/// <summary>Parent resource. Sandbox containers made at run time show as its children.</summary>
public sealed class SandboxesResource(string name) : Resource(name);

/// <summary>One sandbox container. It is not in the app model: the watcher makes it when the container starts.</summary>
public sealed class SandboxResource(string name, SandboxesResource parent) : Resource(name), IResourceWithParent<SandboxesResource>
{
    public SandboxesResource Parent { get; } = parent;
}

public static class SandboxExtensions
{
    public const string Label = "autobots.sandbox";

    public static IResourceBuilder<SandboxesResource> AddSandboxes(this IDistributedApplicationBuilder builder)
    {
        var sandboxes = new SandboxesResource("sandboxes");
        builder.Services.AddSingleton(sandboxes);
        builder.Services.AddHostedService<SandboxResourceWatcher>();
        return builder.AddResource(sandboxes)
            .WithInitialState(new CustomResourceSnapshot
            {
                ResourceType = "Sandboxes",
                State = KnownResourceStates.Running,
                Properties = [],
            });
    }
}
