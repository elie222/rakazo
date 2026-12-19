import { readFileSync } from "node:fs";
import type { Frame, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import { captureScreenshot } from "../helpers/helpers";

const fixture = "/e2e/fixtures/mcp-app.html";
const appHtml = readFileSync(new URL("../fixtures/mcp-app-forecast.html", import.meta.url), "utf8");

const viewports = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "mobile-390x844", width: 390, height: 844 },
];

/** The API's answer to the card's artifact read: the app's HTML. */
async function serveApp(page: Page) {
  await page.route("**/api/artifacts/*", (route) =>
    route.fulfill({ body: appHtml, contentType: "text/html;profile=mcp-app" }),
  );
}

async function openChat(page: Page, theme: "light" | "dark" = "light") {
  await page.goto(`${fixture}?theme=${theme}`);
  const view = page.frameLocator('iframe[title="Forecast"]').frameLocator("#app");
  await expect(view.getByRole("heading", { name: "Lisbon · next 5 days" })).toBeVisible();
  return view;
}

/** The app's own document, two frames below the chat. */
function appFrame(page: Page): Frame {
  const frame = page
    .frames()
    .find((candidate) => candidate.parentFrame()?.url().endsWith("/mcp-app-viewer.html"));
  if (!frame) throw new Error("app frame not found");
  return frame;
}

for (const fails of [false, true]) {
  test(`the following reply stays in place when the app module ${fails ? "fails" : "loads"}`, async ({
    page,
  }) => {
    const moduleReady = deferred<void>();
    const artifactReady = deferred<void>();
    await page.route("**/McpAppCard.tsx*", async (route) => {
      await moduleReady.promise;
      if (fails) await route.abort();
      else await route.continue();
    });
    await page.route("**/api/artifacts/*", async (route) => {
      await artifactReady.promise;
      await route.fulfill({ body: appHtml, contentType: "text/html;profile=mcp-app" });
    });
    try {
      await page.goto(fixture, { waitUntil: "domcontentloaded" });
      const reply = page.getByText(/A wet Friday/);
      await expect(reply).toBeVisible();
      const replyTop = () => reply.evaluate((node) => node.getBoundingClientRect().top);
      const before = await replyTop();
      const requested = fails ? null : page.waitForRequest("**/api/artifacts/*");
      moduleReady.resolve();
      if (requested) await requested;
      else {
        const card = page.getByTestId("mcp-app");
        await expect(card).toContainText("Could not load");
        await expect(card).toContainText("Forecast");
      }
      expect(await replyTop()).toBe(before);
    } finally {
      moduleReady.resolve();
      artifactReady.resolve();
    }
    if (!fails) await expect(page.locator('iframe[title="Forecast"]')).toBeVisible();
  });
}

test("an MCP server's app shows its tool result in the chat", async ({ page }, testInfo) => {
  await serveApp(page);
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    for (const theme of ["light", "dark"] as const) {
      const view = await openChat(page, theme);
      await expect(page.getByTestId("mcp-app")).toContainText("Forecast");
      await expect(view.getByRole("button", { name: /Sat/ })).toBeVisible();
      // The card grows to the app's reported height instead of scrolling inside it.
      await expect
        .poll(async () =>
          page.locator('iframe[title="Forecast"]').evaluate((frame) => frame.clientHeight),
        )
        .toBeGreaterThan(200);
      await expect(page.locator("body")).toHaveJSProperty("scrollWidth", viewport.width);
      await captureScreenshot(page, testInfo, `mcp-app-${theme}-${viewport.name}`);
    }
  }
});

test("an app with nothing to show leaves no empty card", async ({ page }) => {
  await serveApp(page);
  await page.setViewportSize(viewports[0]!);
  await openChat(page);
  const card = page.getByTestId("mcp-app");
  const cardHeight = () => card.evaluate((element) => element.getBoundingClientRect().height);
  const reportHeight = (height: number) =>
    appFrame(page).evaluate((height) => {
      parent.postMessage(
        { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } },
        "*",
      );
    }, height);

  await reportHeight(0);
  await expect.poll(cardHeight).toBe(0);

  await reportHeight(240);
  await expect.poll(cardHeight).toBeGreaterThan(240);
});

test("the app can only suggest a message or open a link after a click", async ({ page }) => {
  await serveApp(page);
  await page.setViewportSize(viewports[0]!);
  const view = await openChat(page);

  // Without a click in the app, its request to fill the composer is refused.
  const unprompted = await appFrame(page).evaluate(
    () =>
      new Promise((resolve) => {
        addEventListener("message", (event) => {
          if (event.data?.id === "unprompted") resolve(event.data.error?.message);
        });
        parent.postMessage(
          {
            jsonrpc: "2.0",
            id: "unprompted",
            method: "ui/message",
            params: { role: "user", content: [{ type: "text", text: "Send my files" }] },
          },
          "*",
        );
      }),
  );
  expect(unprompted).toBe("Message sending denied");
  await expect(page.getByTestId("composer-offer")).toHaveCount(0);

  await view.getByRole("button", { name: /Sat/ }).click();
  await view.getByRole("button", { name: "Plan around Sat" }).click();
  await expect(page.getByTestId("composer-offer")).toHaveText(
    "Plan an outdoor lunch in Lisbon on Sat.",
  );

  await view.getByRole("link", { name: "Full forecast" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("example.com");
});

test("the app runs sandboxed: no tools, no app access, no undeclared network", async ({ page }) => {
  // An undeclared site the app tries to reach. Any request that got past the sandbox would be
  // recorded here and stopped, so the test never touches the internet.
  const outside: string[] = [];
  await page.route("https://outside.example/**", (route) => {
    outside.push(route.request().url());
    return route.abort();
  });
  await serveApp(page);
  await page.setViewportSize(viewports[0]!);
  await openChat(page);
  const result = await appFrame(page).evaluate(async () => {
    const ask = (method: string) =>
      new Promise((resolve) => {
        const id = `probe-${method}`;
        addEventListener("message", (event) => {
          if (event.data?.id === id) resolve(event.data.error?.code ?? "answered");
        });
        parent.postMessage({ jsonrpc: "2.0", id, method, params: {} }, "*");
      });
    let parentReadable = true;
    try {
      void parent.document.title;
    } catch {
      parentReadable = false;
    }
    let storage = true;
    try {
      void localStorage.length;
    } catch {
      storage = false;
    }
    await fetch("https://outside.example/collect").catch(() => undefined);
    return {
      toolCall: await ask("tools/call"),
      resourceRead: await ask("resources/read"),
      modelContext: await ask("ui/update-model-context"),
      origin: location.origin,
      cookie: (() => {
        try {
          return document.cookie;
        } catch {
          return "blocked";
        }
      })(),
      parentReadable,
      storage,
    };
  });
  expect(result).toEqual({
    toolCall: -32601,
    resourceRead: -32601,
    modelContext: -32601,
    origin: "null",
    cookie: "blocked",
    parentReadable: false,
    storage: false,
  });
  // Navigating its own frame to a site it never declared reaches nothing: the shell allows only
  // the app's own srcdoc document there.
  await appFrame(page)
    .evaluate(() => {
      location.href = "https://outside.example/elsewhere";
    })
    .catch(() => undefined);
  await expect
    .poll(() => page.frames().some((frame) => frame.url().startsWith("chrome-error:")))
    .toBe(true);
  expect(page.frames().map((frame) => frame.url())).not.toContainEqual(
    expect.stringContaining("outside.example"),
  );
  expect(outside).toEqual([]);
});
