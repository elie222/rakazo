import { PAGE_RUNTIME_PATH } from "@autobots/core";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

test("ColumnSeries draws a comparison series in quiet grey beside the primary one", async ({
  page,
  request,
}, testInfo) => {
  const runtime = await request.get(PAGE_RUNTIME_PATH);
  await expect(runtime).toBeOK();
  await page.route("**/*", (route) => route.abort());
  await page.setViewportSize({ width: 900, height: 900 });
  const labels = ["Jan", "Feb", "Mar", "Apr", "May", "Jun"];
  const series = [
    { name: "This year", values: [42, 51, 47, 63, 58, 71] },
    { name: "Last year", values: [38, 44, 49, 52, 50, 60], comparison: true },
  ];
  const code = `
    exports.default = function Revenue() {
      const labels = ${JSON.stringify(labels)};
      const series = ${JSON.stringify(series)};
      return React.createElement(Page, { title: "Revenue vs last year" },
        React.createElement(Section, { heading: "Side by side (k$)" },
          React.createElement(ColumnSeries, { labels, series, unit: "k$" })),
        React.createElement(Section, { heading: "Stacked (k$)" },
          React.createElement(ColumnSeries, { labels, series, stacked: true, unit: "k$" })));
    };
  `;
  await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
  await page.addScriptTag({ content: await runtime.text() });
  await page.addScriptTag({
    content: `window.AutobotsPage.mount(${JSON.stringify({ code, theme: "light", errorTitle: "Error", lang: "en" })});`,
  });

  const charts = page.locator(".rk-chart");
  await expect(charts).toHaveCount(2);
  for (const chart of await charts.all()) {
    await expect(chart.locator("path[data-comparison]")).toHaveCount(labels.length);
    const quiet = await chart
      .locator("path[data-comparison]")
      .first()
      .evaluate((node) => getComputedStyle(node).fillOpacity);
    expect(Number(quiet)).toBeLessThan(1);
  }

  await captureScreenshot(page, testInfo, "page-column-series-comparison");
});
