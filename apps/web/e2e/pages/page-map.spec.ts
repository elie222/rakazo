import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { pageViewerCode } from "@rakazo/page-kit/compile";
import { buildPageRuntime } from "@rakazo/page-kit/runtime-build";

let runtime = "";
test.beforeAll(async () => {
  runtime = await buildPageRuntime();
});
test.use({ viewport: { width: 700, height: 560 }, reducedMotion: "reduce" });

/** A stand-in picture, so no map service is called. */
const picture = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#e9e6dd"/><path d="M0 250Q300 190 640 230M200 0L330 360M0 90L640 120" stroke="#fff" stroke-width="10" fill="none"/></svg>',
)}`;

async function openMap(page: Page, lang: string) {
  const source = `export default function Trip() {
    return <Page title="Saturday" lang="${lang}"><PlaceMap markers={[
      { lat: 33.7205, lng: -116.405, label: "Cahuilla Hills Park", category: "Hike", detail: "7:30 AM" },
      { lat: 33.719, lng: -116.388, label: "Shadow Mountain Golf Club", category: "Golf" },
    ]} /></Page>;
  }`;
  const boot = JSON.stringify({
    code: pageViewerCode(source),
    theme: "light",
    errorTitle: "Error",
  });
  // With no frame around it the page is its own host, so this answers what the app would.
  await page.setContent(
    `<!doctype html><html data-theme="light"><body><div id="root"></div><script>addEventListener("message", ({ data }) => {
      if (data.type === "rakazo-page:map") postMessage({ type: "rakazo-page:map-answer", id: data.id, image: ${JSON.stringify(picture)}, attribution: "Fake map" }, "*");
    });</script><script>${runtime.replaceAll("</script", "<\\/script")}</script><script>RakazoPage.mount(${boot.replaceAll("<", "\\u003c")});</script></body></html>`,
  );
  await expect(page.locator(".rk-map-card img")).toBeVisible();
}

for (const lang of ["en", "he"]) {
  test(`a map pin opens its details and Escape closes them (${lang})`, async ({
    page,
  }, testInfo) => {
    await openMap(page, lang);
    // The picture is never mirrored: the eastern place stays on the right in both directions.
    const [west, east] = await page.locator(".rk-map-pin").all();
    expect((await west!.boundingBox())!.x).toBeLessThan((await east!.boundingBox())!.x);
    await west!.click();
    await expect(page.locator(".rk-map-popup")).toContainText("7:30 AM");
    const screenshot = testInfo.outputPath(`page-map-${lang}.png`);
    await page.locator(".rk-map").screenshot({ path: screenshot, caret: "hide" });
    await testInfo.attach(`page-map-${lang}`, { contentType: "image/png", path: screenshot });
    // Dragging the map carries the open popup with it.
    const card = (await page.locator(".rk-map-card").boundingBox())!;
    const before = (await west!.boundingBox())!.x;
    await page.mouse.move(card.x + 20, card.y + card.height - 20);
    await page.mouse.down();
    await page.mouse.move(card.x + 60, card.y + card.height - 20, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator(".rk-map-popup")).toContainText("7:30 AM");
    expect((await west!.boundingBox())!.x - before).toBeCloseTo(40, 0);
    await page.keyboard.press("Escape");
    await expect(page.locator(".rk-map-popup")).toHaveCount(0);
  });
}
