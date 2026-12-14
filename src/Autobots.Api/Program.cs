var builder = WebApplication.CreateBuilder(args);
builder.AddServiceDefaults();
builder.AddAutobotsDatabase();

var app = builder.Build();
app.MapDefaultEndpoints();
app.MapGet("/ping", () => Results.Ok(new { service = "api", time = DateTimeOffset.UtcNow }));
app.Run();
