using Microsoft.EntityFrameworkCore;

namespace Autobots.Data.Persistence;

public static class DatabaseOptions
{
    /// <summary>The one place that sets Npgsql and snake_case names for the context.</summary>
    public static DbContextOptionsBuilder<AutobotsDbContext> Configure(DbContextOptionsBuilder<AutobotsDbContext> options, string connectionString)
    {
        options.UseNpgsql(connectionString, npgsql => npgsql.MigrationsAssembly(typeof(AutobotsDbContext).Assembly.GetName().Name))
            .UseSnakeCaseNamingConvention();
        return options;
    }
}
