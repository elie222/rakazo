using Microsoft.AspNetCore.Mvc;

namespace Autobots.Web.Controllers;

public sealed class HomeController(IHttpClientFactory httpClientFactory) : Controller
{
    public async Task<IActionResult> Index(CancellationToken cancellationToken)
    {
        using var response = await httpClientFactory.CreateClient("api").GetAsync("/ping", cancellationToken);
        ViewData["ApiStatus"] = (int)response.StatusCode;
        return View();
    }
}
