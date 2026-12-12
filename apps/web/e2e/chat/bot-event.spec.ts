import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const event = {
  id: "event",
  event: "monitor.server.disk.measured",
  topic: "server.disk.measured",
  sender: { botId: "monitor", name: "Monitor" },
  data: { status: "full", percent: 92, mount: "/" },
  hop: 1,
  createdAt: "2026-01-01T09:10:03Z",
  deliveredAt: "2026-01-01T09:10:03Z",
  receivers: [
    {
      botId: "logger",
      name: "Logger",
      fired: true,
      routines: [{ id: "r1", name: "Log every disk event", where: null }],
    },
    {
      botId: "reporter",
      name: "Reporter",
      fired: true,
      routines: [{ id: "r2", name: "Report full disks", where: { status: ["full"] } }],
    },
    {
      botId: "pager",
      name: "Pager",
      fired: false,
      routines: [{ id: "r3", name: "Page on root disk", where: { mount: ["/var"] } }],
    },
  ],
};

test("event view shows who an event woke, why, and its data", async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/rpc/routines/spaceEvent", (route) =>
    route.fulfill({ json: { json: event } }),
  );
  await page.goto("/e2e/fixtures/bot-event.html");
  const view = page.getByTestId("bot-event-view");
  await expect(view.getByText("Woke 2 bots", { exact: false })).toBeVisible();
  const fired = view.locator('[data-testid="bot-event-receiver"][data-fired="true"]');
  await expect(fired).toHaveCount(2);
  await expect(fired.filter({ hasText: "Reporter" }).getByTestId("bot-event-match")).toHaveText(
    "status: full",
  );
  const asleep = view.locator('[data-testid="bot-event-receiver"][data-fired="false"]');
  await expect(asleep).toContainText("Didn't match");
  await expect(asleep.getByTestId("bot-event-match")).toContainText("wants mount: /var");
  await expect(view.getByTestId("bot-event-json")).toContainText('"percent": 92');
  await expect(view.locator("[data-matched]")).toContainText('"status"');
  for (const theme of ["dark", "light"]) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    await captureScreenshot(page, testInfo, `bot-event-${theme}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await captureScreenshot(page, testInfo, "bot-event-narrow");
  await fired
    .filter({ hasText: "Reporter" })
    .getByRole("button", { name: "Conversation with Reporter" })
    .click();
  await expect(page.locator("body")).toHaveAttribute("data-opened-peer", "Reporter");
});

test("bot-to-bot history shows events between the messages, in time order", async ({
  page,
}, testInfo) => {
  const message = (id: string, createdAt: string, blocks: unknown[]) => ({
    id,
    role: "system",
    createdAt,
    blocks,
  });
  await page.route("**/rpc/threads/messages", (route) =>
    route.fulfill({
      json: {
        json: {
          messages: [
            message("asked", "2026-01-01T09:00:00Z", [
              {
                kind: "bot_message_sent",
                toBotId: "peer",
                toBotName: "Researcher",
                text: "Watch the disk for me",
              },
            ]),
            message("sent", "2026-01-01T09:10:03Z", [
              {
                kind: "bot_event_sent",
                eventId: "event",
                event: "chief.server.disk.measured",
                toBots: [
                  { botId: "peer", botName: "Researcher" },
                  { botId: "logger", botName: "Logger" },
                ],
              },
            ]),
            message("got", "2026-01-01T09:10:09Z", [
              {
                kind: "bot_event_received",
                eventId: "reply",
                event: "researcher.report.disk.written",
                fromBotId: "peer",
                fromBotName: "Researcher",
              },
            ]),
          ],
          olderCursor: null,
        },
      },
    }),
  );
  await page.route("**/rpc/routines/spaceEvent", async (route) => {
    const { json } = route.request().postDataJSON() as { json: { eventId: string } };
    await route.fulfill({
      json: {
        json:
          json.eventId === "event"
            ? {
                ...event,
                sender: { botId: "chief", name: "Chief" },
                receivers: [
                  {
                    botId: "peer",
                    name: "Researcher",
                    fired: true,
                    routines: [{ id: "r", name: "Report", where: { status: ["full"] } }],
                  },
                  {
                    botId: "logger",
                    name: "Logger",
                    fired: true,
                    routines: [{ id: "l", name: "Log", where: null }],
                  },
                ],
              }
            : { ...event, id: "reply", topic: "report.disk.written", receivers: [] },
      },
    });
  });
  await page.goto("/e2e/fixtures/peer-rich-replies.html");
  const view = page.getByTestId("peer-conversation-view");
  const cards = view.getByTestId("peer-event-card");
  await expect(cards).toHaveCount(2);
  await expect(view.getByText("Watch the disk for me")).toBeVisible();
  await expect(cards.first().getByTestId("bot-event-match")).toHaveText("status: full");
  await expect(cards.first()).toContainText("Also woke 1 bot");
  await captureScreenshot(page, testInfo, "peer-history-with-events");
});

test("an event opened from a conversation shows where it sits and steps back to it", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/rpc/routines/spaceEvent", (route) =>
    route.fulfill({ json: { json: event } }),
  );
  await page.goto("/e2e/fixtures/bot-event.html?from");
  const crumbs = page.getByTestId("bot-event-breadcrumb");
  await expect(crumbs.getByTestId("bot-event-crumb-chat")).toHaveText(/Monitor.*Reporter/);
  await expect(crumbs).toContainText("server.disk.measured");
  await captureScreenshot(page, testInfo, "bot-event-breadcrumb");
  await crumbs.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-back", "true");
});
