var builder = DistributedApplication.CreateBuilder(args);

// One setting points the stack at another Postgres; otherwise a container keeps the data.
var database = builder.Configuration["ConnectionStrings:autobots"] is not null
    ? builder.AddConnectionString("autobots")
    : builder.AddPostgres("postgres").WithDataVolume().WithPgWeb().AddDatabase("autobots");

// api and worker run as host processes, so DATA_DIR is one shared folder (a volume only fits containers).
var dataDir = Path.Combine(builder.AppHostDirectory, ".data");
Directory.CreateDirectory(dataDir);

var api = builder.AddDotnetProject("api", "../Autobots.Api/Autobots.Api.csproj")
    .WithReference(database)
    .WithEnvironment("DATA_DIR", dataDir)
    .WithHttpEndpoint(env: "ASPNETCORE_URLS")
    .WithHttpHealthCheck("/health");

builder.AddDotnetProject("worker", "../Autobots.Worker/Autobots.Worker.csproj")
    .WithReference(database)
    .WithEnvironment("DATA_DIR", dataDir)
    .WithHttpEndpoint(env: "ASPNETCORE_URLS")
    .WithHttpHealthCheck("/health");

builder.AddDotnetProject("web", "../Autobots.Web/Autobots.Web.csproj")
    .WithReference(api)
    .WaitFor(api)
    .WithExternalHttpEndpoints()
    .WithHttpEndpoint(env: "ASPNETCORE_URLS")
    .WithHttpHealthCheck("/health");

builder.Build().Run();
