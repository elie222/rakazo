using System.Text.Json.Nodes;

namespace Autobots.Data.Entities;

public sealed class ChatThread
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid? BotId { get; set; }
    public Guid AccountId { get; set; }
    public int NextMessageSeq { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Message
{
    public Guid Id { get; set; } = Ids.New();
    public Guid ThreadId { get; set; }
    /// <summary>Position in the thread. Unique per thread.</summary>
    public int Seq { get; set; }
    /// <summary>One of <c>user</c>, <c>bot</c>, <c>system</c>.</summary>
    public required string Role { get; set; }
    public JsonArray Blocks { get; set; } = [];
    public Guid? BotId { get; set; }
    public Guid? AuthorAccountId { get; set; }
    public Guid? RunId { get; set; }
    /// <summary>Client-chosen key that makes a resend idempotent.</summary>
    public string? ClientNonce { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Attachment
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid? MessageId { get; set; }
    public required string FileName { get; set; }
    public required string ContentType { get; set; }
    public long SizeBytes { get; set; }
    public required string StorageKey { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Run
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid BotId { get; set; }
    public Guid ThreadId { get; set; }
    public Guid AccountId { get; set; }
    /// <summary>One of <c>queued</c>, <c>running</c>, <c>waiting</c>, <c>completed</c>, <c>failed</c>, <c>cancelled</c>.</summary>
    public string Status { get; set; } = "queued";
    /// <summary>What started the run: <c>message</c>, <c>routine</c> or <c>handoff</c>.</summary>
    public string Trigger { get; set; } = "message";
    public string? ModelId { get; set; }
    public string? Error { get; set; }
    public string? LeaseOwner { get; set; }
    public long LeaseFence { get; set; }
    public DateTimeOffset? LeaseExpiresAt { get; set; }
    public DateTimeOffset? WakeAt { get; set; }
    public Guid? RoutineId { get; set; }
    public string? ClientNonce { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset? CompletedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Approval
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid RunId { get; set; }
    public required string ToolName { get; set; }
    public JsonObject Arguments { get; set; } = [];
    /// <summary>One of <c>pending</c>, <c>approved</c>, <c>denied</c>.</summary>
    public string Status { get; set; } = "pending";
    public Guid? DecidedByAccountId { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Routine
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid BotId { get; set; }
    public required string Name { get; set; }
    public required string Prompt { get; set; }
    public required string CronExpression { get; set; }
    public DateTimeOffset? PausedAt { get; set; }
    public DateTimeOffset? NextRunAt { get; set; }
    public DateTimeOffset? LastRunAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}
