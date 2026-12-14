// A web host, so the worker can answer /health and /alive for Aspire.
var builder = WebApplication.CreateBuilder(args);
builder.AddServiceDefaults();
builder.AddAutobotsDatabase();

var app = builder.Build();
app.MapDefaultEndpoints();
app.Run();
