using Aspire.Hosting.ApplicationModel;
using Docker.DotNet;
using Docker.DotNet.Models;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Autobots.AppHost;

/// <summary>
/// Watches Docker for containers with the label <c>autobots.sandbox=true</c> and shows each one in the
/// Aspire dashboard as a child of <c>sandboxes</c>, with its state, properties and console log.
/// </summary>
public sealed class SandboxResourceWatcher(
    SandboxesResource parent,
    ResourceNotificationService notifications,
    ResourceLoggerService loggers,
    ILogger<SandboxResourceWatcher> logger) : BackgroundService
{
    private readonly Dictionary<string, SandboxResource> _known = [];
    private readonly Dictionary<string, CancellationTokenSource> _logStreams = [];

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var docker = new DockerClientConfiguration().CreateClient();
        try
        {
            await WatchAsync(docker, stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
        catch (Exception exception) when (exception is DockerApiException or HttpRequestException or IOException)
        {
            // No Docker, no sandboxes: the rest of the stack keeps running.
            logger.LogWarning(exception, "Sandbox watcher stopped: Docker is not reachable.");
        }
    }

    private async Task WatchAsync(DockerClient docker, CancellationToken cancellationToken)
    {
        var filters = new Dictionary<string, IDictionary<string, bool>>
        {
            ["label"] = new Dictionary<string, bool> { [$"{SandboxExtensions.Label}=true"] = true },
        };

        var existing = await docker.Containers.ListContainersAsync(
            new ContainersListParameters { All = true, Filters = filters }, cancellationToken);
        foreach (var container in existing)
        {
            await RefreshAsync(docker, container.ID, cancellationToken);
        }

        var eventFilters = new Dictionary<string, IDictionary<string, bool>>(filters)
        {
            ["type"] = new Dictionary<string, bool> { ["container"] = true },
        };
        var events = new Progress<Message>(message => _ = HandleEventAsync(docker, message, cancellationToken));
        await docker.System.MonitorEventsAsync(new ContainerEventsParameters { Filters = eventFilters }, events, cancellationToken);
    }

    private async Task HandleEventAsync(DockerClient docker, Message message, CancellationToken cancellationToken)
    {
        try
        {
            await RefreshAsync(docker, message.Actor.ID, cancellationToken);
        }
        catch (Exception exception) when (exception is DockerApiException or HttpRequestException or OperationCanceledException)
        {
            logger.LogDebug(exception, "Could not refresh sandbox {Id}.", message.Actor.ID);
        }
    }

    private async Task RefreshAsync(DockerClient docker, string id, CancellationToken cancellationToken)
    {
        ContainerInspectResponse container;
        try
        {
            container = await docker.Containers.InspectContainerAsync(id, cancellationToken);
        }
        catch (DockerContainerNotFoundException)
        {
            await HideAsync(id);
            return;
        }

        var name = container.Name.TrimStart('/');
        SandboxResource resource;
        lock (_known)
        {
            if (!_known.TryGetValue(id, out resource!))
            {
                resource = new SandboxResource(name, parent);
                _known[id] = resource;
            }
        }

        var state = container.State.Running ? KnownResourceStates.Running
            : container.State.Status is "created" or "restarting" ? KnownResourceStates.Starting
            : KnownResourceStates.Exited;
        var startedAt = DateTime.TryParse(container.State.StartedAt, out var started) && started.Year > 1 ? started : (DateTime?)null;
        var finishedAt = DateTime.TryParse(container.State.FinishedAt, out var finished) && finished.Year > 1 ? finished : (DateTime?)null;

        await notifications.PublishUpdateAsync(resource, snapshot => snapshot with
        {
            ResourceType = "Sandbox",
            State = new ResourceStateSnapshot(state, state == KnownResourceStates.Running ? KnownResourceStateStyles.Success : KnownResourceStateStyles.Info),
            StartTimeStamp = startedAt,
            StopTimeStamp = state == KnownResourceStates.Exited ? finishedAt : null,
            ExitCode = state == KnownResourceStates.Exited ? (int)container.State.ExitCode : null,
            Relationships = [new RelationshipSnapshot(parent.Name, "Parent")],
            Properties =
            [
                new ResourcePropertySnapshot("container.id", container.ID),
                new ResourcePropertySnapshot("container.image", container.Config.Image),
                .. container.Config.Labels.Where(l => l.Key.StartsWith("autobots.", StringComparison.Ordinal))
                    .Select(l => new ResourcePropertySnapshot($"label.{l.Key}", l.Value)),
            ],
        });

        if (container.State.Running)
        {
            StartLogStream(docker, id, resource, cancellationToken);
        }
    }

    /// <summary>The container was removed: keep the resource out of the dashboard list.</summary>
    private async Task HideAsync(string id)
    {
        SandboxResource? resource;
        lock (_known)
        {
            _known.Remove(id, out resource);
        }

        if (resource is not null)
        {
            await notifications.PublishUpdateAsync(resource, snapshot => snapshot with { IsHidden = true });
        }
    }

    private void StartLogStream(DockerClient docker, string id, SandboxResource resource, CancellationToken stoppingToken)
    {
        lock (_logStreams)
        {
            if (_logStreams.ContainsKey(id))
            {
                return;
            }

            var source = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            _logStreams[id] = source;
            _ = StreamLogsAsync(docker, id, resource, source.Token);
        }
    }

    private async Task StreamLogsAsync(DockerClient docker, string id, SandboxResource resource, CancellationToken cancellationToken)
    {
        var log = loggers.GetLogger(resource);
        try
        {
            var lines = new Progress<string>(line => log.LogInformation("{Line}", line.TrimEnd()));
            await docker.Containers.GetContainerLogsAsync(
                id,
                new ContainerLogsParameters { Follow = true, ShowStdout = true, ShowStderr = true, Timestamps = false, Tail = "all" },
                cancellationToken,
                lines);
        }
        catch (Exception exception) when (exception is DockerApiException or HttpRequestException or IOException or OperationCanceledException)
        {
            logger.LogDebug(exception, "Log stream for sandbox {Id} ended.", id);
        }
        finally
        {
            lock (_logStreams)
            {
                _logStreams.Remove(id);
            }
        }
    }
}
