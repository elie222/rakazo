using System.Text.Json.Nodes;

namespace Autobots.Data.Entities;

public sealed class ModelConnection
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public required string Name { get; set; }
    /// <summary>Protocol: <c>openai-compatible</c> or <c>anthropic</c>.</summary>
    public required string Kind { get; set; }
    public string? BaseUrl { get; set; }
    public string? EncryptedApiKey { get; set; }
    public string? DefaultModelId { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Bot
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public required string Name { get; set; }
    public string Description { get; set; } = "";
    public string Instructions { get; set; } = "";
    public string Color { get; set; } = "";
    public Guid? ModelConnectionId { get; set; }
    public string? ModelId { get; set; }
    public string? ThinkingLevel { get; set; }
    public Guid? ComputerId { get; set; }
    public DateTimeOffset? ArchivedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class BotSecret
{
    public Guid Id { get; set; } = Ids.New();
    public Guid BotId { get; set; }
    public required string Name { get; set; }
    public required string EncryptedValue { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Skill
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public required string Name { get; set; }
    public string Instructions { get; set; } = "";
    public JsonArray Files { get; set; } = [];
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class BotSkill
{
    public Guid BotId { get; set; }
    public Guid SkillId { get; set; }
}

public sealed class MemoryEntry
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    /// <summary>Null means the fact belongs to the whole space.</summary>
    public Guid? BotId { get; set; }
    public required string Content { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Integration
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public required string Name { get; set; }
    /// <summary>MCP transport: <c>http</c> or <c>stdio</c>.</summary>
    public required string Transport { get; set; }
    public string? Url { get; set; }
    public string? EncryptedConfig { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class BotIntegration
{
    public Guid BotId { get; set; }
    public Guid IntegrationId { get; set; }
}

public sealed class Page
{
    public Guid Id { get; set; } = Ids.New();
    public Guid SpaceId { get; set; }
    public Guid? BotId { get; set; }
    public required string Title { get; set; }
    public int CurrentVersion { get; set; }
    public string? ShareToken { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class PageVersion
{
    public Guid Id { get; set; } = Ids.New();
    public Guid PageId { get; set; }
    public int Version { get; set; }
    public required string Content { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}
