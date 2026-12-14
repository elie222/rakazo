using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.ChangeTracking;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Autobots.Data.Persistence;

/// <summary>Stores a value as <c>jsonb</c> using System.Text.Json.</summary>
public static class JsonColumn
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    public static PropertyBuilder<T> HasJsonColumn<T>(this PropertyBuilder<T> property) where T : class
    {
        property.HasColumnType("jsonb")
            .HasConversion(
                value => JsonSerializer.Serialize(value, Options),
                text => Deserialize<T>(text))
            .Metadata.SetValueComparer(new ValueComparer<T>(
                (a, b) => JsonSerializer.Serialize(a, Options) == JsonSerializer.Serialize(b, Options),
                value => JsonSerializer.Serialize(value, Options).GetHashCode(StringComparison.Ordinal),
                value => Deserialize<T>(JsonSerializer.Serialize(value, Options))));
        return property;
    }

    private static T Deserialize<T>(string text) where T : class
        => JsonSerializer.Deserialize<T>(text, Options) ?? throw new InvalidOperationException("A jsonb column held null.");
}
