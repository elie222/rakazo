using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Autobots.Data.Persistence;

/// <summary>Lets <c>dotnet ef</c> build the context without the AppHost.</summary>
public sealed class DesignTimeFactory : IDesignTimeDbContextFactory<AutobotsDbContext>
{
    public AutobotsDbContext CreateDbContext(string[] args)
        => new(DatabaseOptions.Configure(new DbContextOptionsBuilder<AutobotsDbContext>(), "Host=localhost;Database=autobots").Options);
}
