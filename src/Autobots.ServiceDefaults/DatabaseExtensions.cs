using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Npgsql;

namespace Microsoft.Extensions.Hosting;

public static partial class DatabaseExtensions
{
    /// <summary>Adds the shared <c>autobots</c> Postgres data source and logs the server version at startup.</summary>
    public static TBuilder AddAutobotsDatabase<TBuilder>(this TBuilder builder) where TBuilder : IHostApplicationBuilder
    {
        builder.AddNpgsqlDataSource("autobots");
        builder.Services.AddHostedService<DatabaseVersionLogger>();
        return builder;
    }

    private sealed partial class DatabaseVersionLogger(NpgsqlDataSource dataSource, ILogger<DatabaseVersionLogger> logger) : IHostedService
    {
        public async Task StartAsync(CancellationToken cancellationToken)
        {
            await using var command = dataSource.CreateCommand("SHOW server_version");
            var version = await command.ExecuteScalarAsync(cancellationToken);
            var host = new NpgsqlConnectionStringBuilder(dataSource.ConnectionString).Host;
            var versionText = Convert.ToString(version, System.Globalization.CultureInfo.InvariantCulture);
            LogConnected(logger, versionText, host);
        }

        [LoggerMessage(Level = LogLevel.Information, Message = "Connected to Postgres {Version} at {Host}")]
        private static partial void LogConnected(ILogger logger, string? version, string? host);

        public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }
}
