using Autobots.AppHost;

var builder = DistributedApplication.CreateBuilder(args);

// One setting points the stack at another Postgres; otherwise a container keeps the data.
var database = builder.Configuration["ConnectionStrings:autobots"] is not null
    ? builder.AddConnectionString("autobots")
    : builder.AddPostgres("postgres").WithDataVolume().WithPgWeb().AddDatabase("autobots");

// api and worker run as host processes, so DATA_DIR is one shared folder (a volume only fits containers).
var dataDir = Path.Combine(builder.AppHostDirectory, ".data");
Directory.CreateDirectory(dataDir);

// Applies the schema, then exits. api and worker start only after it finishes.
var migrator = builder.AddDotnetProject("migrator", "../Autobots.Data.Migrator/Autobots.Data.Migrator.csproj")
    .WithReference(database)
    .WaitFor(database);

var api = builder.AddDotnetProject("api", "../Autobots.Api/Autobots.Api.csproj", NoLaunchProfile)
    .WithReference(database)
    .WaitFor(database)
    .WaitForCompletion(migrator)
    .WithEnvironment("DATA_DIR", dataDir)
    .WithKestrelUrl()
    .WithHttpHealthCheck("/health", endpointName: "http");

builder.AddDotnetProject("worker", "../Autobots.Worker/Autobots.Worker.csproj", NoLaunchProfile)
    .WithReference(database)
    .WaitFor(database)
    .WaitForCompletion(migrator)
    .WithEnvironment("DATA_DIR", dataDir)
    .WithKestrelUrl()
    .WithHttpHealthCheck("/health", endpointName: "http");

builder.AddDotnetProject("web", "../Autobots.Web/Autobots.Web.csproj", NoLaunchProfile)
    .WithReference(api)
    .WaitFor(api)
    .WithExternalHttpEndpoints()
    .WithKestrelUrl()
    .WithHttpHealthCheck("/health", endpointName: "http");

builder.AddSandboxes();

builder.Build().Run();

// The AppHost owns ports and URLs. A launch profile (Visual Studio writes one) would make dotnet run bind its own ports.
static void NoLaunchProfile(ProjectResourceOptions options) => options.ExcludeLaunchProfile = true;

internal static class KestrelExtensions
{
    /// <summary>Gives the project one HTTP endpoint and tells Kestrel the full URL to bind (Aspire only sets the port). No proxy, so Kestrel owns the port.</summary>
    public static IResourceBuilder<T> WithKestrelUrl<T>(this IResourceBuilder<T> builder)
        where T : IResourceWithEndpoints, IResourceWithEnvironment
    {
        var endpoint = builder.WithHttpEndpoint(env: "PORT", isProxied: false).GetEndpoint("http");
        return builder
            .WithEnvironment("ASPNETCORE_URLS", ReferenceExpression.Create($"http://localhost:{endpoint.Property(EndpointProperty.Port)}"))
            // Visual Studio gives the AppHost a hosting startup assembly that child processes cannot load.
            .WithEnvironment("ASPNETCORE_PREVENTHOSTINGSTARTUP", "true");
    }
}
