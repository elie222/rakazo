namespace Autobots.Data.Entities;

public sealed class Account
{
    public Guid Id { get; set; } = Ids.New();
    public required string Email { get; set; }
    public string Name { get; set; } = "";
    public string? PasswordHash { get; set; }
    public bool IsAdmin { get; set; }
    public string TimeZone { get; set; } = "UTC";
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class Space
{
    public Guid Id { get; set; } = Ids.New();
    public required string Name { get; set; }
    public bool IsDefault { get; set; }
    public Guid? CreatedByAccountId { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class SpaceMember
{
    public Guid SpaceId { get; set; }
    public Guid AccountId { get; set; }
    /// <summary>One of <c>owner</c>, <c>admin</c>, <c>member</c>.</summary>
    public string Role { get; set; } = "member";
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}
