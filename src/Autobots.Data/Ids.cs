namespace Autobots.Data;

/// <summary>One source for row ids: time-ordered GUIDs, so new rows append to the index.</summary>
public static class Ids
{
    public static Guid New() => Guid.CreateVersion7();
}
