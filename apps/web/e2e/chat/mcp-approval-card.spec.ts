import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const ENDPOINT = "https://mcp.workspace.example.test/oauth/v2/servers/weather/mcp";

test("MCP approval card keeps actions horizontal with primary on the right across widths and themes", async ({
  page,
}, testInfo) => {
  for (const { label, width, height } of [
    { label: "wide", width: 1280, height: 900 },
    { label: "narrow", width: 360, height: 800 },
  ]) {
    await page.setViewportSize({ width, height });
    for (const theme of ["dark", "light"] as const) {
      await page.goto(`/e2e/fixtures/gallery.html?embed&scenario=rich&theme=${theme}`);
      const transcript = page.getByTestId("transcript");
      // The rich scenario renders a lazy chart and image above the cards; wait for them so scroll settles.
      await expect(page.locator("svg[class^='plot-']")).toBeVisible();
      await expect
        .poll(() =>
          page
            .locator('img[alt="whiteboard.svg"]')
            .evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBeGreaterThan(0);
      const card = page.getByTestId("mcp-approval-card");
      await expect(page.getByTestId("product-cards").first()).toBeVisible();
      await expect(card).toBeVisible();
      await card.evaluate((node) => node.scrollIntoView({ block: "center" }));
      await expect(card).toBeInViewport();

      const endpoint = card.getByText(ENDPOINT, { exact: true });
      const notNow = card.getByRole("button", { name: "Not now", exact: true });
      const connect = card.getByRole("button", { name: "Connect", exact: true });
      await expect(endpoint).toBeVisible();
      await expect(notNow).toBeVisible();
      await expect(connect).toBeVisible();

      const [cardBox, endpointBox, notNowBox, connectBox] = await Promise.all([
        card.boundingBox(),
        endpoint.boundingBox(),
        notNow.boundingBox(),
        connect.boundingBox(),
      ]);
      expect(cardBox).not.toBeNull();
      expect(endpointBox).not.toBeNull();
      expect(notNowBox).not.toBeNull();
      expect(connectBox).not.toBeNull();

      // Both buttons share one horizontal row with primary (Connect) on the right.
      expect(Math.abs(notNowBox!.y - connectBox!.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(notNowBox!.height - connectBox!.height)).toBeLessThanOrEqual(1);
      expect(connectBox!.x).toBeGreaterThan(notNowBox!.x + notNowBox!.width);

      // The endpoint spans the header width above the action row and stays inside the card.
      expect(notNowBox!.y).toBeGreaterThanOrEqual(endpointBox!.y + endpointBox!.height - 1);
      expect(endpointBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(endpointBox!.x + endpointBox!.width).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width + 1,
      );
      expect(notNowBox!.x).toBeGreaterThanOrEqual(cardBox!.x - 1);
      expect(connectBox!.x + connectBox!.width).toBeLessThanOrEqual(
        cardBox!.x + cardBox!.width + 1,
      );
      expect(await transcript.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);

      await captureScreenshot(page, testInfo, `mcp-approval-card-${label}-${theme}`);
    }
  }
});
