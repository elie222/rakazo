import { expect, test } from "@playwright/test";
import { PAGE_RUNTIME_PATH, pageViewerDocument } from "@rakazo/core/page-viewer";
import { CHART_CATALOG } from "@rakazo/core/plot-catalog";
import { pageViewerCode } from "@rakazo/page-kit/compile";
import { captureScreenshot } from "../helpers/helpers";

test("a chat plot fits a Page alongside an existing chart and resizes with it", async ({
  page,
  request,
}, testInfo) => {
  const runtime = await request.get(PAGE_RUNTIME_PATH);
  expect(runtime.ok()).toBe(true);
  const spec = CHART_CATALOG.find((entry) => entry.name === "multi line")!.spec;
  const code = pageViewerCode(`export default function Report(){
    return <Page title="Quarterly sales">
      <Plot spec={${JSON.stringify({ ...spec, height: 240 })}}/>
      <Section heading="Total sales">
        <Columns points={${JSON.stringify([210, 317, 309, 368].map((value, i) => ({ label: `Q${i + 1}`, value })))}}/>
      </Section>
    </Page>
  }`);
  await page.setViewportSize({ width: 800, height: 920 });
  await page.setContent(
    pageViewerDocument({
      runtime: await runtime.text(),
      code,
      theme: "light",
      errorTitle: "Error",
    }),
  );
  const plot = page.locator(".rk-embedded-plot svg");
  await expect(plot.locator('[aria-label="line"] path')).toHaveCount(2);
  await expect(page.locator(".rk-column path")).toHaveCount(4);
  await expect
    .poll(() => plot.evaluate((svg) => Number(svg.getAttribute("width"))))
    .toBeGreaterThan(520);
  await captureScreenshot(page, testInfo, "page-chat-plot");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => plot.evaluate((svg) => Number(svg.getAttribute("width"))))
    .toBeLessThan(390);
  await expect(plot.locator('[aria-label="line"] path')).toHaveCount(2);
});
