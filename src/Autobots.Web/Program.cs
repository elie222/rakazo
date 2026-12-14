var builder = WebApplication.CreateBuilder(args);
builder.AddServiceDefaults();
builder.Services.AddControllersWithViews();
builder.Services.AddHttpClient("api", client => client.BaseAddress = new Uri("https+http://api"));

var app = builder.Build();
app.UseStaticFiles();
app.MapDefaultEndpoints();
app.MapDefaultControllerRoute();
app.Run();
