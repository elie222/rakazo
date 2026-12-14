using System.Text.Json.Nodes;

namespace Autobots.Data.Entities;

public sealed class Computer
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    /// <summary><c>docker</c> or <c>kubernetes</c>.</summary>
    public required string Kind { get; set; }
    public string State { get; set; } = "created";
    /// <summary>Container id or pod name.</summary>
    public string? ExternalId { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Screen
{
    public Guid Id { get; set; } = Ids.New();
    public Guid ComputerId { get; set; }
    public int Width { get; set; }
    public int Height { get; set; }
    public int Generation { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class BackupJob
{
    public Guid Id { get; set; } = Ids.New();
    /// <summary>Null means the whole install.</summary>
    public Guid? SpaceId { get; set; }
    public required string Kind { get; set; }
    public string Status { get; set; } = "queued";
    public string? StorageKey { get; set; }
    public string? Error { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Experiment
{
    /// <summary>Registered key. The first variant is the control.</summary>
    public required string Key { get; set; }
    public JsonArray Variants { get; set; } = [];
    public bool Enabled { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

/// <summary>A row that lets one process at a time own a key. See <see cref="Persistence.LeaseRules"/>.</summary>
public sealed class Lease
{
    public required string Key { get; set; }
    /// <summary>Higher than the fence of every earlier holder of the key.</summary>
    public long Fence { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
}
