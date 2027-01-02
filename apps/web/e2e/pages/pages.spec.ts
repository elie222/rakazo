import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { PageComment, PageDetail } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  createNamedBot,
  openBotPanel,
  rpc,
  signup,
} from "../helpers/helpers";

function dashboard(churn: string) {
  return `const data = { signups: [42, 51, 47, 63, 58, 71, 66], labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] };
function Dashboard() {
  const [period, setPeriod] = useState("7d");
  const [targets, setTargets] = useState(false);
  const points = useMemo(() => data.signups.map((value, i) => ({ label: data.labels[i], value })), []);
  return (
    <Page width="wide" title="Test dashboard" summary="A sample dashboard with made-up example data, to show what a Page looks like and how its controls work.">
      <Section heading="Headline figures">
        <Segmented options={[{ value: "7d", label: "Last 7 days" }, { value: "30d", label: "Last 30 days" }]} value={period} onChange={setPeriod} />
        <Text>All numbers here are example data, not real metrics. Method: https://example.com/metrics</Text>
        <ReplyButton label="Ask about churn" reply="Why did churn change this week?" />
        <CopyButton label="Copy MRR" text="MRR $12,400" />
        <Toggle label={targets ? "Targets shown" : "Show targets"} value={targets} onChange={setTargets} />
        <Metrics metrics={[{ value: "$12,400", label: "MRR", icon: "banknote" }, { value: "398", label: "New users", icon: "user-plus" }, { value: "${churn}", label: "Churn", tone: "warning", icon: "trending-down" }, { value: "4.8%", label: "Trial to paid", icon: "percent" }]} />
      </Section>
      <Grid columns={2}>
        <Section heading="Signups over time"><LineChart points={points} ceiling={86} floor={0} labels={["Signups"]} /></Section>
        <Section heading="Signups by source"><Bars bars={[{ label: "Organic search", value: 46, display: "46%" }, { label: "Direct", value: 24, display: "24%" }]} emphasis={0} /></Section>
      </Grid>
    </Page>
  );
}
export default Dashboard;`;
}

/**
 * The page document, two sandboxed frames down. A chat card's preview has the same title, so pass
 * the open page's view to act on that page while it is still loading.
 */
function pageFrame(page: Page | Locator, title: string) {
  return page
    .locator(`iframe[title="${title}"]`)
    .last()
    .contentFrame()
    .locator("iframe#preview")
    .contentFrame();
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(text);
  await composer.press("Enter");
}

test("a week calendar keeps its days aligned in a desktop two-column page", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-calendar-${Date.now()}@rakazo.test`, "password12", "Calendar Reader");
  await completeOnboarding(page);
  const title = "Calendar layout";
  const source = `function CalendarPage() {
    return <Page width="wide" title="Calendar layout">
      <Section heading="Daily activity"><CalendarHeatmap from="2026-11-09" to="2026-11-10" days={[
        { date: "2026-11-09", value: 4 },
        { date: "2026-11-10", value: 10 },
        { date: "2026-11-16", value: 1000 }
      ]} /></Section>
      <Grid columns={2}>
        <Section heading="Week"><WeekView week="2026-11-09" events={[
          { date: "2026-11-09", start: 9, end: 10, title: "Monday event" },
          { date: "2026-11-15", start: 9.5, end: 10.5, title: "Sunday event" },
          { date: "2026-11-16", start: 22, end: 23, title: "Next week event" }
        ]} /></Section>
        <Section heading="Day"><DayView start={8} end={18} events={[
          { start: 9.5, end: 10.5, title: "Day event" }
        ]} /></Section>
      </Grid>
    </Page>;
  }
  export default CalendarPage;`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: `Open ${title}` }).click();
  const frame = pageFrame(page, title);
  await expect(frame.getByText("Sunday event")).toBeAttached();
  const layout = await frame.locator(".rk-grid").evaluate((grid) => {
    const cards = [...grid.querySelectorAll(":scope > .rk-section")];
    const week = cards[0]!.querySelector(".rk-cal-timed")!;
    const day = cards[1]!.querySelector(".rk-cal-timed")!;
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width };
    };
    const heads = [...week.querySelectorAll(".rk-cal-head")].map(rect);
    const columns = [...week.querySelectorAll(".rk-cal-column")].map(rect);
    const sunday = week.querySelector(".rk-cal-column:last-child .rk-cal-event")!;
    const dayColumns = [...day.querySelectorAll(".rk-cal-column")].map(rect);
    return {
      cards: cards.map(rect),
      heads,
      columns,
      weekGrid: rect(week.querySelector(".rk-cal-columns")!),
      weekHeight: week.querySelector(".rk-cal-body")!.getBoundingClientRect().height,
      weekScroll: { client: week.clientWidth, scroll: week.scrollWidth },
      sunday: rect(sunday),
      sundayText: sunday.textContent,
      dayColumns,
      dayGrid: rect(day.querySelector(".rk-cal-columns")!),
      dayEvent: rect(day.querySelector(".rk-cal-event")!),
      dayText: day.querySelector(".rk-cal-event")!.textContent,
    };
  });
  expect(layout.cards).toHaveLength(2);
  expect(layout.cards[1]!.x).toBeGreaterThan(layout.cards[0]!.x);
  expect(layout.cards[1]!.y).toBeCloseTo(layout.cards[0]!.y, 0);
  // The card is too narrow for seven 64px days, so the week scrolls inside it instead of
  // wrapping Sunday into a second row or spilling out of the card.
  expect(layout.weekScroll.scroll).toBeGreaterThan(layout.weekScroll.client);
  expect(layout.columns[6]!.x + layout.columns[6]!.width).toBeLessThanOrEqual(
    layout.weekGrid.x + layout.weekGrid.width + 1,
  );
  expect(layout.heads).toHaveLength(7);
  expect(layout.columns).toHaveLength(7);
  for (let i = 0; i < 7; i++) {
    expect(layout.columns[i]!.y).toBeCloseTo(layout.columns[0]!.y, 0);
    expect(Math.abs(layout.heads[i]!.x - layout.columns[i]!.x)).toBeLessThanOrEqual(1);
  }
  expect(layout.weekHeight).toBeCloseTo(88, 0);
  await expect(frame.getByText("Next week event")).toHaveCount(0);
  expect(layout.sundayText).toContain("Sunday event");
  expect(layout.sunday.y - layout.columns[6]!.y).toBeCloseTo(23, 0);
  expect(layout.dayColumns).toHaveLength(1);
  expect(layout.dayColumns[0]!.width).toBeCloseTo(layout.dayGrid.width - 1, 0);
  expect(layout.dayEvent.y - layout.dayColumns[0]!.y).toBeCloseTo(67, 0);
  expect(layout.dayText).toContain("Day event");
  expect(layout.dayText).toContain("9:30");
  const heatmap = frame.getByRole("img", { name: /highest 10$/ });
  await expect(heatmap).toBeVisible();
  const heatmapColors = await heatmap
    .locator(".rk-day")
    .evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).backgroundColor));
  expect(heatmapColors).toHaveLength(2);
  expect(new Set(heatmapColors).size).toBe(2);
  await captureScreenshot(page, testInfo, "page-calendar-two-columns");
});

test("a reader's ticks and notes stay on the page after it reopens", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-state-${Date.now()}@rakazo.test`, "password12", "Packer");
  await completeOnboarding(page);
  const title = "Lisbon packing list";
  const source = `function Trip() {
    const [notes, setNotes] = usePageState("notes", "");
    return <Page title="Lisbon packing list" summary="Four nights, carry-on only.">
      <Section heading="Documents"><Checklist saveAs="documents" items={[
        { text: "Passport", done: true },
        { text: "Boarding pass on phone", meta: "Check in opens Thursday" },
        { text: "Travel insurance card" }
      ]} /></Section>
      <Section heading="Notes"><Input label="Anything else" value={notes} onChange={setNotes} placeholder="Add a note" /></Section>
    </Page>;
  }
  export default Trip;`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: `Open ${title}` }).click();
  const pageId = new URL(page.url()).searchParams.get("page")!;
  const view = page.getByTestId("page-view");
  let frame = pageFrame(view, title);
  await frame.getByText("Boarding pass on phone").click();
  await frame.getByLabel("Anything else").fill("Adapter for EU plugs");
  await expect
    .poll(async () => (await rpc<PageDetail>(page, "pages/get", { pageId })).readerState)
    .toEqual({ documents: { "Boarding pass on phone": true }, notes: "Adapter for EU plugs" });

  await page.reload();
  frame = pageFrame(view, title);
  await expect(frame.getByRole("checkbox", { name: "Boarding pass on phone" })).toBeChecked();
  await expect(frame.getByRole("checkbox", { name: "Travel insurance card" })).not.toBeChecked();
  await expect(frame.getByLabel("Anything else")).toHaveValue("Adapter for EU plugs");
  await captureScreenshot(page, testInfo, "page-saved-checklist");
});

test("a day calendar fits a phone-width page while a week calendar scrolls", async ({
  page,
}, testInfo) => {
  await signup(page, `pages-day-${Date.now()}@rakazo.test`, "password12", "Calendar Reader");
  await completeOnboarding(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const title = "Calendar on a phone";
  const source = `function CalendarPage() {
    const events = [{ start: 9.25, end: 10.25, title: "Design review" }];
    return <Page title="Calendar on a phone">
      <Section heading="Day"><DayView start={9} end={11} events={events} /></Section>
      <Section heading="Day (RTL)"><div dir="rtl"><DayView start={9} end={11} events={events} /></div></Section>
      <Section heading="Week"><WeekView week="2026-11-09" start={9} end={11} events={[
        { date: "2026-11-15", start: 9, end: 10, title: "Sunday review" }
      ]} /></Section>
    </Page>;
  }
  export default CalendarPage;`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: `Open ${title}` }).click();
  const frame = pageFrame(page, title);
  await expect(frame.locator(".rk-cal-timed")).toHaveCount(3);
  const layout = await frame.locator(".rk-page").evaluate((root) => {
    const inside = (outer: Element, inner: Element) => {
      const a = outer.getBoundingClientRect();
      const b = inner.getBoundingClientRect();
      return b.left >= a.left && b.right <= a.right;
    };
    const days = [...root.querySelectorAll(".rk-cal-timed:not(.rk-cal-week)")].map((day) => ({
      overflow: day.scrollWidth - day.clientWidth,
      axisVisible: inside(day, day.querySelector(".rk-cal-hours span")!),
      eventVisible: inside(day, day.querySelector(".rk-cal-event")!),
    }));
    const week = root.querySelector(".rk-cal-week")!;
    return { days, weekOverflow: week.scrollWidth - week.clientWidth };
  });
  expect(layout.days).toHaveLength(2);
  for (const day of layout.days) {
    expect(day).toMatchObject({ axisVisible: true, eventVisible: true });
    expect(day.overflow).toBeLessThanOrEqual(1);
  }
  expect(layout.weekOverflow).toBeGreaterThan(0);
  await captureScreenshot(page, testInfo, "page-day-calendar-phone");
});

test("a long Page scrolls in its chat card and opens from the preview", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-scroll-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);

  const title = "Garden plans";
  const source = `export default function GardenPlans() {
    return <Page title="Garden plans" summary="A planting plan for the community garden.">
      <div style={{ minHeight: "100vh" }}>
        <Section heading="What to plant">
          {Array.from({ length: 7 }, (_, i) => <Text key={i}>Garden bed {i + 1} has room for two rows of seedlings.</Text>)}
        </Section>
      </div>
      <Section heading="Next steps"><Text>Water the seedlings each morning.</Text></Section>
    </Page>;
  }`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);

  const card = page.getByTestId("page-card").filter({ hasText: title });
  const preview = card.getByRole("region", { name: `Preview of ${title}` });
  const fade = card.getByTestId("page-card-preview-fade");
  const lastLine = pageFrame(page, title).getByText("Water the seedlings each morning.");
  await expect(preview).toBeVisible({ timeout: 30_000 });
  await expect(lastLine).toBeAttached();
  await expect(lastLine).not.toBeInViewport();
  const viewportHeight = await lastLine.evaluate(() => window.innerHeight);
  expect(viewportHeight).toBeLessThan(
    await preview.evaluate((element) => element.clientHeight * 2),
  );

  await page.mouse.move(0, 0);
  const transparentScrollbar = "rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)";
  await expect(preview).toHaveCSS("scrollbar-color", transparentScrollbar);
  await expect(fade).toBeVisible();
  await expect(fade).toHaveCSS("height", "100px");
  const previewWidth = await preview.evaluate((element) => element.clientWidth);
  await captureScreenshot(page, testInfo, "page-chat-card-idle");

  await preview.hover();
  await expect(preview).not.toHaveCSS("scrollbar-color", transparentScrollbar);
  expect(await preview.evaluate((element) => element.clientWidth)).toBe(previewWidth);

  const scrollTop = () => preview.evaluate((element) => element.scrollTop);
  await card.getByRole("button", { name: `Open ${title}` }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(preview).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect.poll(scrollTop).toBeGreaterThan(0);
  await page.keyboard.press("Home");
  await expect.poll(scrollTop).toBe(0);

  await page.mouse.wheel(0, 2_000);
  await expect(lastLine).toBeInViewport({ ratio: 0.95 });
  await expect(fade).toBeHidden();
  expect(await lastLine.evaluate(() => window.innerHeight)).toBe(viewportHeight);
  const view = page.getByTestId("page-view");
  await expect(view).toBeHidden();
  await captureScreenshot(page, testInfo, "page-chat-card-scrolled");

  await page.mouse.wheel(0, -100);
  await expect(fade).toBeVisible();
  await preview.click();
  await expect(view).toBeVisible();
  await expect(pageFrame(page, title).getByRole("heading", { name: title })).toBeVisible();
  await view.getByRole("button", { name: "Close page" }).click();
  await expect(view).toBeHidden();
  await expect(preview).toBeFocused();
});

test("a Page preview grows when an absolute item overflows the document body", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-overflow-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);

  const title = "Planting notes";
  const source = `export default function PlantingNotes() {
    const [expanded, setExpanded] = useState(false);
    return <Page title="Planting notes">
      <div style={{ height: 100 }}>
        <button type="button" onClick={() => setExpanded(true)}>Move notes</button>
        <div style={{ position: "absolute", top: expanded ? 1050 : 36 }}>
          <Text>Leave room for the beans to climb.</Text>
        </div>
      </div>
    </Page>;
  }`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);

  const card = page.getByTestId("page-card").filter({ hasText: title });
  const preview = card.getByTestId("page-card-preview");
  const frame = pageFrame(page, title);
  const note = frame.getByText("Leave room for the beans to climb.");
  await expect(note).toBeInViewport({ ratio: 0.95, timeout: 30_000 });
  const bodyHeight = () => note.evaluate(() => document.body.scrollHeight);
  const initialBodyHeight = await bodyHeight();
  const overflow = () => preview.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(await overflow()).toBeLessThanOrEqual(1);

  const openButton = card.getByRole("button", { name: `Open ${title}` });
  const view = page.getByTestId("page-view");
  // The short card's open button covers the preview. Click inside that visible area.
  await preview.scrollIntoViewIfNeeded();
  const previewBox = (await preview.boundingBox())!;
  await page.mouse.click(previewBox.x + previewBox.width / 2, previewBox.y + previewBox.height / 2);
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await expect(openButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(view).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();

  // Trigger the page component's own update inside the otherwise inert preview.
  await frame.locator("button").filter({ hasText: "Move notes" }).dispatchEvent("click");
  await expect(note).not.toBeInViewport();
  expect(await bodyHeight()).toBe(initialBodyHeight);
  await expect.poll(overflow).toBeGreaterThan(500);
  await preview.hover();
  await page.mouse.wheel(0, 2_000);
  await expect(note).toBeInViewport({ ratio: 0.95 });
  await expect(card.getByTestId("page-card-preview-fade")).toBeHidden();
});

test("wheel scrolling within a Page preview keeps the chat following new messages", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  const stamp = Date.now();
  await signup(page, `pages-follow-${stamp}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const botId = await activeBotId(page);

  const title = "Garden checklist";
  const source = `export default function Checklist() {
    return <Page title="Garden checklist">
      {Array.from({ length: 24 }, (_, i) => <Text key={i}>Check the soil in garden bed {i + 1}.</Text>)}
    </Page>;
  }`;
  await send(
    page,
    `call save_page with ${JSON.stringify({ title, source })}\nthen say Checklist ready.`,
  );
  await expect(page.getByText("Checklist ready.", { exact: true }).last()).toBeVisible();

  const transcript = page.getByTestId("transcript");
  const preview = page.getByRole("region", { name: `Preview of ${title}` });
  const gapToEnd = () =>
    transcript.evaluate(
      (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
    );
  const chatTop = () => transcript.evaluate((element) => element.scrollTop);
  const previewTop = () => preview.evaluate((element) => element.scrollTop);
  await expect.poll(gapToEnd).toBeLessThan(2);
  await preview.hover();
  const initialChatTop = await chatTop();
  await page.mouse.wheel(0, 300);
  await expect.poll(previewTop).toBeGreaterThan(200);
  const innerTop = await previewTop();
  await page.mouse.wheel(0, -80);
  await expect.poll(previewTop).toBeLessThan(innerTop);
  expect(await previewTop()).toBeGreaterThan(0);
  expect(await chatTop()).toBe(initialChatTop);

  // A send outside this tab exercises follow mode without the composer's own-send snap.
  const note = `Fresh garden notes ${stamp}`;
  await rpc(page, "threads/send", {
    botId,
    text: `work for 1 second ${note}\nWatering schedule\nTool check\nSeed count\nMulch delivery`,
    clientNonce: `page-follow-${stamp}`,
  });
  await expect(page.getByTestId("message-user-bubble").filter({ hasText: note })).toBeInViewport();
  await expect.poll(gapToEnd).toBeLessThan(2);

  await preview.hover();
  await preview.press("Home");
  await expect.poll(previewTop).toBe(0);
  const beforeBoundaryWheel = await chatTop();
  expect(beforeBoundaryWheel).toBeGreaterThan(0);
  await page.mouse.wheel(0, -180);
  await expect.poll(chatTop).toBeLessThan(beforeBoundaryWheel);
  expect(await previewTop()).toBe(0);
});

test("shared page contents jump below the header and copy fallback", async ({
  page,
  browser,
}, testInfo) => {
  await signup(page, `pages-anchor-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const title = "Reading guide";
  const source = `export default function Guide() {
    return <Page title="Reading guide">
      <TableOfContents items={[{ label: "Details", id: "details" }]} />
      <Section heading="Introduction">{Array.from({ length: 30 }, (_, i) => <Text key={i}>An example paragraph before the destination.</Text>)}</Section>
      <Section heading="Details" id="details">{Array.from({ length: 30 }, (_, i) => <Text key={i}>An example paragraph after the destination.</Text>)}</Section>
    </Page>;
  }`;
  await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: `Open ${title}` }).click();
  await page.getByTestId("page-view").getByRole("button", { name: "Share" }).click();
  const share = page.getByTestId("page-share");
  await share.getByRole("radio", { name: /Anyone with the link/ }).click();
  const link = share.getByRole("link", { name: "Open link" });
  await expect(link).toBeVisible();
  const visitor = await browser.newContext({ reducedMotion: "reduce" });
  const outside = await visitor.newPage();
  await outside.setViewportSize({ width: 1280, height: 720 });
  await outside.goto((await link.getAttribute("href"))!);
  const frame = pageFrame(outside, title);
  const target = frame.getByRole("heading", { name: "Details", exact: true });
  const jump = async () => {
    await frame.getByRole("link", { name: "Details", exact: true }).click();
    const header = (await outside.locator("header").boundingBox())!;
    // Nested-frame scrolling rounds fractional CSS coordinates. Allow one pixel, not an
    // obscured heading (the original layout placed it at the top of the viewport).
    await expect
      .poll(async () => (await target.boundingBox())?.y ?? -Infinity)
      .toBeGreaterThanOrEqual(header.y + header.height - 1);
    await expect.poll(async () => (await target.boundingBox())?.y ?? Infinity).toBeLessThan(300);
    expect(await outside.evaluate(() => window.scrollY)).toBe(0);
  };
  await jump();
  await captureScreenshot(outside, testInfo, "page-public-contents-jump");
  // A failed clipboard write leaves the manual-copy prompt outside the page's scroll area.
  await outside.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: () => Promise.reject(new Error("denied")) },
      configurable: true,
    });
    document.execCommand = () => false;
  });
  await outside.getByRole("button", { name: "Copy link" }).click();
  const fallback = outside.getByRole("textbox", { name: "Page link" });
  await expect(fallback).toBeVisible();
  await jump();
  const fallbackBox = (await fallback.boundingBox())!;
  expect((await target.boundingBox())!.y).toBeGreaterThanOrEqual(
    fallbackBox.y + fallbackBox.height - 1,
  );
  await captureScreenshot(outside, testInfo, "page-public-contents-copy-fallback");
  await outside.setViewportSize({ width: 320, height: 120 });
  await target.scrollIntoViewIfNeeded();
  await expect(target).toBeInViewport();
  await captureScreenshot(outside, testInfo, "page-public-short-viewport");
  await outside.setViewportSize({ width: 1280, height: 720 });
  await outside.emulateMedia({ media: "print" });
  await expect(outside.locator("header")).toBeHidden();
  await expect(fallback).toBeHidden();
  expect(
    await outside.locator("[data-page-print]").evaluate((shell) => shell.scrollHeight),
  ).toBeGreaterThan(720);
  await visitor.close();
});

test("a page shows the pictures kept with it to its owner and on its shared link", async ({
  page,
  browser,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-pictures-${Date.now()}@rakazo.test`, "password12", "Trip Planner");
  await completeOnboarding(page);
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 675;
    const draw = canvas.getContext("2d")!;
    const sky = draw.createLinearGradient(0, 0, 0, 675);
    sky.addColorStop(0, "#f4b183");
    sky.addColorStop(0.55, "#c5d7e8");
    sky.addColorStop(1, "#2f5d7c");
    draw.fillStyle = sky;
    draw.fillRect(0, 0, 1200, 675);
    draw.fillStyle = "#fbe3a1";
    draw.beginPath();
    draw.arc(820, 300, 70, 0, Math.PI * 2);
    draw.fill();
    draw.fillStyle = "#1d3b52";
    draw.fillRect(0, 430, 1200, 245);
    draw.fillStyle = "#3c4a3e";
    draw.beginPath();
    draw.moveTo(0, 440);
    draw.lineTo(260, 300);
    draw.lineTo(520, 440);
    draw.fill();
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  const file = await rpc<{ id: string }>(page, "artifacts/create", {
    botId: activeBotId(page),
    name: "harbour.png",
    mimeType: "image/png",
    contentBase64: photo,
  });
  const title = "Harbour weekend";
  const source = `export default function Trip() {
    return <Page title="Harbour weekend" summary="Two nights by the water.">
      <Image src="image:harbour" alt="The harbour at dusk" caption="The view from the quay" ratio="16/9" />
      <CardGrid label="Where to stay">
        <ProductCard title="Quay Hotel" image="image:harbour" price="$180 a night" note="Sea view" />
        <ProductCard title="Old Town Inn" price="$120 a night" note="Ten minutes on foot" />
      </CardGrid>
    </Page>;
  }`;
  await send(
    page,
    `call save_page with ${JSON.stringify({ title, source, images: { harbour: file.id } })}\nthen say Done.`,
  );
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await card.getByRole("button", { name: `Open ${title}` }).click();
  const picture = pageFrame(page, title).getByRole("img", { name: "The harbour at dusk" });
  await expect(picture).toHaveAttribute("src", /^data:image\/webp;base64,/);
  await expect(pageFrame(page, title).getByRole("img", { name: "Quay Hotel" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-pictures");

  await page.getByTestId("page-view").getByRole("button", { name: "Share" }).click();
  const share = page.getByTestId("page-share");
  await share.getByRole("radio", { name: /Anyone with the link/ }).click();
  const link = share.getByRole("link", { name: "Open link" });
  await expect(link).toBeVisible();
  const visitor = await browser.newContext({ reducedMotion: "reduce" });
  const outside = await visitor.newPage();
  await outside.setViewportSize({ width: 1280, height: 860 });
  await outside.goto((await link.getAttribute("href"))!);
  await expect(
    pageFrame(outside, title).getByRole("img", { name: "The harbour at dusk" }),
  ).toHaveAttribute("src", /^data:image\/webp;base64,/);
  await captureScreenshot(outside, testInfo, "page-public-pictures");
  await visitor.close();
});

test("a bot's page shows in its reply, opens full screen, is shared by link and updates", async ({
  page,
  browser,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.uiAppearance", "dark"));
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-${Date.now()}@rakazo.test`, "password12", "Page Owner");
  await rpc(page, "preferences/update", { chatPreferences: { openLinksWithoutPrompt: false } });
  await completeOnboarding(page);

  const title = "Test dashboard (example data)";
  await send(
    page,
    `call save_page with ${JSON.stringify({ title, source: dashboard("2.1%") })}\nthen say I made a ${title} with made-up example data.`,
  );
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  await expect(card).toContainText(title);
  await expect(card).toContainText("Page");
  // The card sits under the reply that introduces it.
  await expect(page.getByTestId("message-bot-bubble").last()).toContainText(`I made a ${title}`);
  await expect(pageFrame(page, title).getByText("$12,400")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-chat-card");

  await card.getByRole("button", { name: `Open ${title}` }).click();
  const view = page.getByTestId("page-view");
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(/[?&]page=/);
  const pageId = new URL(page.url()).searchParams.get("page")!;
  await expect(
    pageFrame(page, title).getByRole("heading", { name: "Test dashboard", level: 1 }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-full-screen");
  // Opening lands on Close, and Tab reaches the title, Download PDF, Install as app, Pin page,
  // Share and Comments before anything in the page.
  await expect(view.getByRole("button", { name: "Close page" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: title })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Download PDF" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Install as app" })).toBeFocused();
  await page.keyboard.press("Tab");
  const pinPage = view.getByRole("button", { name: "Pin page" });
  await expect(pinPage).toBeFocused();
  await pinPage.press("Enter");
  const chatPin = page.getByRole("menuitemcheckbox", { name: "In chat", exact: true });
  await chatPin.click();
  await expect(chatPin).toBeChecked();
  await expect(page.getByRole("menuitemcheckbox", { name: "In sidebar" })).not.toBeChecked();
  await captureScreenshot(page, testInfo, "page-pin-destinations");
  await page.keyboard.press("Escape");
  await expect(pinPage).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Share" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(view.getByRole("button", { name: "Comments" })).toBeFocused();

  // Download PDF opens the print dialog, and on paper only the page shows: no controls, no
  // composer, no chat behind it, and the page at its full height drawn light on a dark app.
  await page.evaluate(() => {
    const counted = window as Window & { printed?: number };
    counted.printed = 0;
    window.print = () => {
      counted.printed = (counted.printed ?? 0) + 1;
    };
  });
  await view.getByRole("button", { name: "Download PDF" }).click();
  expect(await page.evaluate(() => (window as Window & { printed?: number }).printed)).toBe(1);
  await page.emulateMedia({ media: "print" });
  for (const name of ["Close page", title, "Download PDF", "Share"]) {
    await expect(view.getByRole("button", { name })).toBeHidden();
  }
  await expect(page.getByRole("combobox", { name: /^Message/ })).toBeHidden();
  await expect(card).toBeHidden();
  const printedHeading = pageFrame(page, title).getByRole("heading", {
    name: "Test dashboard",
    level: 1,
  });
  await expect(printedHeading).toBeVisible();
  await expect
    .poll(() => printedHeading.evaluate((heading) => getComputedStyle(heading).color))
    .toMatch(/^rgb\((\d|[1-9]\d), (\d|[1-9]\d), (\d|[1-9]\d)\)$/);
  const pageHeight = await pageFrame(page, title)
    .locator("body")
    .evaluate((body) => body.scrollHeight);
  await expect
    .poll(async () => (await page.locator(`iframe[title="${title}"]`).last().boundingBox())?.height)
    .toBeGreaterThanOrEqual(pageHeight);
  await captureScreenshot(page, testInfo, "page-print");
  await page.emulateMedia({ media: null });

  // A reply button on the page fills the chat's composer; the user still sends it.
  const userBubbles = page.getByTestId("message-user-bubble");
  const sentBefore = await userBubbles.count();
  await pageFrame(page, title).getByRole("button", { name: "Ask about churn" }).click();
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await expect(composer).toHaveValue("Why did churn change this week?");
  await expect(userBubbles).toHaveCount(sentBefore);
  await composer.fill("");

  // Copying works where the page's own frame has no clipboard (Safari, phone WebViews): the
  // app copies for it and the button says so.
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await pageFrame(page, title)
    .locator("body")
    .evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: undefined });
    });
  await pageFrame(page, title).getByRole("button", { name: "Copy MRR" }).click();
  await expect(pageFrame(page, title).getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("MRR $12,400");
  // The switch itself takes the click, not only its label.
  await pageFrame(page, title).getByRole("switch").click();
  await expect(pageFrame(page, title).getByRole("switch", { name: "Targets shown" })).toBeChecked();

  // Links in the page ask first, as links in chat do, then open in a new tab through the app.
  await pageFrame(page, title).getByRole("link", { name: "https://example.com/metrics" }).click();
  const leave = page.getByRole("alertdialog", { name: "Open external link?" });
  await expect(leave).toContainText("example.com/metrics");
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    leave.getByRole("button", { name: "Open", exact: true }).click(),
  ]);
  expect(popup.url()).toBe("https://example.com/metrics");
  await popup.close();

  await view.getByRole("button", { name: title }).click();
  await view.getByRole("textbox", { name: "Page title" }).fill("Signups dashboard");
  await view.getByRole("textbox", { name: "Page title" }).press("Enter");
  await expect(view.getByRole("button", { name: "Signups dashboard" })).toBeVisible();

  await view.getByRole("button", { name: "Share" }).click();
  const share = page.getByTestId("page-share");
  await expect(share.getByText("Share “Signups dashboard”")).toBeVisible();
  await expect(share.getByText("Owner", { exact: true })).toBeVisible();
  await share.getByRole("radio", { name: /Anyone with the link/ }).click();
  const openLink = share.getByRole("link", { name: "Open link" });
  await expect(openLink).toBeVisible();
  // The Share button says the page is public.
  await expect(
    view.getByRole("button", { name: "Share, anyone with the link can view" }),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-share-anyone");
  const shareUrl = (await openLink.getAttribute("href"))!;
  expect(new URL(shareUrl).pathname).toMatch(/^\/p\/signups-dashboard-[A-Za-z0-9_-]{43}$/);
  // Copy link works without the Clipboard API, as on a server reached over plain http.
  await page.evaluate(() => {
    const scope = window as unknown as { realClipboard?: Clipboard };
    scope.realClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
  });
  await share.getByRole("button", { name: "Copy link" }).click();
  await expect(share.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect(share.getByRole("status")).toHaveText("Link copied");
  await captureScreenshot(page, testInfo, "page-share-copied");
  const restore = () =>
    page.evaluate(() => {
      const scope = window as unknown as { realClipboard?: Clipboard };
      Object.defineProperty(navigator, "clipboard", {
        value: scope.realClipboard,
        configurable: true,
      });
    });
  await restore();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shareUrl);
  // The label goes back to Copy link after a moment.
  await expect(share.getByRole("button", { name: "Copy link" })).toBeVisible();
  // Where the browser will not copy at all, the link is offered selected to copy by hand.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    Object.defineProperty(document, "execCommand", { value: () => false, configurable: true });
  });
  await share.getByRole("button", { name: "Copy link" }).click();
  await expect(share.getByText("Couldn't copy. Select the link and copy it.")).toBeVisible();
  await expect(share.getByRole("textbox", { name: "Page link" })).toHaveValue(shareUrl);
  await expect(share.getByRole("textbox", { name: "Page link" })).toBeFocused();
  await captureScreenshot(page, testInfo, "page-share-copy-fallback");
  await restore();
  await page.evaluate(() => Reflect.deleteProperty(document, "execCommand"));
  // Escape closes the share popover and leaves the page open.
  await page.keyboard.press("Escape");
  await expect(share).toBeHidden();
  await expect(view).toBeVisible();

  // Signed out, the link opens the page and nothing else.
  const visitor = await browser.newContext({ colorScheme: "dark" });
  const outside = await visitor.newPage();
  // The link is the page's only key: no search engine indexes it and no Referer carries it on.
  const served = await outside.goto(shareUrl);
  expect(served?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
  expect(served?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(outside.locator('meta[name="robots"]')).toHaveAttribute(
    "content",
    "noindex, nofollow",
  );
  await expect(outside.getByRole("heading", { name: "Signups dashboard", level: 1 })).toBeVisible();
  await expect(outside.getByRole("button", { name: "Download PDF" })).toBeVisible();
  await expect(outside.getByRole("link", { name: "Open Rakazo" })).toBeVisible();
  await expect(pageFrame(outside, "Signups dashboard").getByText("$12,400")).toBeVisible();
  // There is no chat beside a shared page, so its reply buttons do nothing.
  await expect(
    pageFrame(outside, "Signups dashboard").getByRole("button", { name: "Ask about churn" }),
  ).toBeDisabled();
  await captureScreenshot(outside, testInfo, "page-public");
  await visitor.grantPermissions(["clipboard-read", "clipboard-write"]);
  await pageFrame(outside, "Signups dashboard").getByRole("button", { name: "Copy MRR" }).click();
  await expect(
    pageFrame(outside, "Signups dashboard").getByRole("button", { name: "Copied" }),
  ).toBeVisible();
  expect(await outside.evaluate(() => navigator.clipboard.readText())).toBe("MRR $12,400");
  // The viewer's own Copy link works over plain http too.
  await outside.evaluate(() => {
    const scope = window as unknown as { realClipboard?: Clipboard };
    scope.realClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
  await outside.getByRole("button", { name: "Copy link" }).click();
  await expect(outside.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(
    await outside.evaluate(() =>
      (window as unknown as { realClipboard: Clipboard }).realClipboard.readText(),
    ),
  ).toBe(shareUrl);
  // The page's code failing to download is not a blank page: the visitor can try again.
  await outside.route("**/api/v1/assets/page-runtime.js", (route) =>
    route.fulfill({ status: 503 }),
  );
  await outside.reload();
  await expect(outside.getByRole("alert")).toHaveText("Couldn't load this page. Try again.");
  await outside.unroute("**/api/v1/assets/page-runtime.js");
  await outside.getByRole("button", { name: "Try again" }).click();
  await expect(pageFrame(outside, "Signups dashboard").getByText("$12,400")).toBeVisible();

  // The docked composer talks to the same chat, naming the page.
  await send(page, "make the churn tile red");
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await expect(page).not.toHaveURL(/[?&]page=/);
  await expect(card).toContainText(/Page · Shared · \S/);
  await captureScreenshot(page, testInfo, "page-card-shared");
  await expect(
    page.getByTestId("message-user-bubble").filter({ hasText: "make the churn tile red" }),
  ).toBeVisible();
  // It replies to the page's card, so the bot reads which page it is about by id.
  const history = await rpc<{
    messages: Array<{ id: string; replyToMessageId?: string; blocks: Array<{ kind: string }> }>;
  }>(page, "threads/messages", { botId: activeBotId(page) });
  const asked = history.messages.find((message) =>
    message.blocks.some(
      (block) =>
        block.kind === "text" && "text" in block && block.text === "make the churn tile red",
    ),
  );
  const target = history.messages.find((message) => message.id === asked?.replyToMessageId);
  expect(target?.blocks).toContainEqual({ kind: "page", pageId, version: 1, title });

  await send(
    page,
    `call save_page with ${JSON.stringify({ pageId, title: "Signups dashboard", source: dashboard("1.9%") })}\nthen say Updated [Signups dashboard](page:${pageId}) with the new churn figure.`,
  );
  // Anyone with the link would see the change at once, so the bot asks first. The sidebar's
  // unread preview can show the same words, so look for the card in the transcript.
  await expect(
    page.getByTestId("transcript").getByText("Update shared page “Signups dashboard”?"),
  ).toBeVisible({
    timeout: 30_000,
  });
  await captureScreenshot(page, testInfo, "page-shared-update-approval");
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(card).toHaveCount(2, { timeout: 30_000 });
  await expect(card.first()).toContainText("Updated below");
  await expect(card.last()).not.toContainText("Updated below");
  // Previews draw once their card scrolls near view.
  await card.last().scrollIntoViewIfNeeded();
  await expect(pageFrame(page, "Signups dashboard").getByText("1.9%")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-updated-below");

  // The reply names the page as a chip that opens it.
  const chip = page.getByTestId("message-bot-bubble").last().getByRole("button", {
    name: "Signups dashboard",
  });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(view).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`[?&]page=${pageId}`));
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();

  // The older card opens the latest version.
  await card.first().getByRole("button", { name: "Open Signups dashboard" }).click();
  await expect(view).toBeVisible();
  await expect(pageFrame(page, "Signups dashboard").getByText("1.9%")).toBeVisible();
  await page.keyboard.press("Escape");

  await openBotPanel(page);
  await page
    .getByTestId("bot-pages")
    .getByRole("button", { name: /^Signups dashboard/ })
    .click();
  await expect(view).toBeVisible();

  // Turning the link off breaks it at once.
  await view.getByRole("button", { name: "Share" }).click();
  const onlyYou = share.getByRole("radio", { name: /Only you/ });
  await expect(
    share
      .locator("label")
      .filter({ has: page.getByRole("radio", { name: /Only you/ }) })
      .getByText("The shared link stops working"),
  ).toBeVisible();
  await onlyYou.click();
  await expect(share.getByRole("link", { name: "Open link" })).toBeHidden();
  await outside.reload();
  await expect(outside.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
  await expect(outside.getByRole("link", { name: "Open Rakazo" })).toBeVisible();
  await captureScreenshot(outside, testInfo, "page-public-unavailable");
  // Busy or unreachable is not gone: the visitor is asked to try again.
  await outside.route("**/api/v1/pages/shared/**", (route) => route.fulfill({ status: 503 }));
  await outside.reload();
  await expect(outside.getByRole("alert")).toHaveText("Couldn't load this page. Try again.");
  await captureScreenshot(outside, testInfo, "page-public-error");
  await outside.unroute("**/api/v1/pages/shared/**");
  await outside.getByRole("button", { name: "Try again" }).click();
  await expect(outside.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
  await visitor.close();
  await page.keyboard.press("Escape");
  await expect(share).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();

  // The panel's pages pin and delete a page after naming it.
  const library = page.getByTestId("bot-pages");
  const more = library.getByRole("button", { name: "Actions for Signups dashboard" });
  await more.click();
  await captureScreenshot(page, testInfo, "page-library-menu");
  await page.getByRole("menuitem", { name: "Pin" }).click();
  await expect(page.getByRole("menuitem", { name: "Pin" })).toBeHidden();
  await more.click();
  await expect(page.getByRole("menuitem", { name: "Unpin" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-library-pinned");
  await page.getByRole("menuitem", { name: "Restore earlier version" }).click();
  const restoring = page.getByRole("alertdialog", { name: "Restore earlier version" });
  await restoring.getByRole("button", { name: /^View v1 / }).click();
  await expect(view.getByRole("button", { name: "Back to latest" })).toBeVisible();
  await expect(pageFrame(page, title).getByText("2.1%")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-earlier-version");
  await page.keyboard.press("Escape");
  await openBotPanel(page);
  await more.click();
  await page.getByRole("menuitem", { name: "Restore earlier version" }).click();
  await restoring.getByRole("radio", { name: /^v1 / }).click();
  await captureScreenshot(page, testInfo, "page-restore-version");
  await restoring.getByRole("button", { name: "Restore" }).click();
  await expect(restoring).toBeHidden();
  await library.getByRole("button", { name: /^Signups dashboard/ }).click();
  await expect(view).toBeVisible();
  await expect(pageFrame(page, "Signups dashboard").getByText("1.9%")).toBeHidden();
  await captureScreenshot(page, testInfo, "page-restored");
  await view.getByRole("button", { name: "Restore earlier version" }).click();
  await expect(restoring.getByRole("radio", { name: /^v2 / })).toBeVisible();
  await restoring.getByRole("button", { name: "Cancel" }).click();
  await page.keyboard.press("Escape");
  await expect(view).toBeHidden();
  await more.click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Signups dashboard?" });
  await captureScreenshot(page, testInfo, "page-delete-confirm");
  await confirm.getByRole("button", { name: "Delete" }).click();
  // A bot with no pages shows no Pages section at all.
  await expect(library).toHaveCount(0);
  await captureScreenshot(page, testInfo, "page-library-empty");
});

function tiny(heading: string) {
  return `function Tiny() {
  return <Page title="${heading}"><Text>${heading} body</Text></Page>;
}
export default Tiny;`;
}

/** The server makes the change, then the connection drops before its answer arrives. */
async function loseAnswer(route: Route) {
  await route.fetch();
  await route.abort("failed");
}

/** Closes the open page, and first its Share popover if that is showing. */
async function closePage(page: Page) {
  const share = page.getByTestId("page-share");
  if (await share.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(share).toBeHidden();
  }
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("page-view")).toBeHidden();
}

test("in the macOS app a page's top row sits below the window controls and its close button clicks", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.uiAppearance", "dark"));
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-mac-${Date.now()}@rakazo.test`, "password12", "Page Owner");
  await completeOnboarding(page);
  const title = "Test dashboard (example data)";
  await send(
    page,
    `call save_page with ${JSON.stringify({ title, source: dashboard("2.1%") })}\nthen say done.`,
  );
  await expect(page.getByTestId("page-card")).toHaveCount(1, { timeout: 30_000 });
  // The desktop app's bridge on macOS, whose traffic lights sit 16px in from the top left.
  await page.addInitScript(() => {
    (window as unknown as { rakazoDesktop: { platform: string } }).rakazoDesktop = {
      platform: "darwin",
    };
  });
  await page.reload();
  await page
    .getByTestId("page-card")
    .getByRole("button", { name: `Open ${title}` })
    .click();
  const view = page.getByTestId("page-view");
  await expect(
    pageFrame(page, title).getByRole("heading", { name: "Test dashboard", level: 1 }),
  ).toBeVisible();
  const close = view.getByRole("button", { name: "Close page" });
  // Below the 12px traffic lights at y 16, and outside the window's drag areas, which Electron
  // applies through anything drawn over them. macOS draws the lights from x=16 to about x=68.
  const box = await close.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(36);
  // Close page must clear the 72px traffic-light strip (#3450).
  expect(box!.x).toBeGreaterThanOrEqual(72);
  for (const control of [
    close,
    view.getByRole("button", { name: title }),
    view.getByRole("button", { name: "Share" }),
  ]) {
    expect(
      await control.evaluate((el) => getComputedStyle(el).getPropertyValue("app-region")),
    ).not.toBe("drag");
  }
  await captureScreenshot(page, testInfo, "page-full-screen-macos");
  await close.click();
  await expect(view).toBeHidden();

  // #3757: on a narrow window the nav hamburger must clear the same traffic-light strip.
  await page.setViewportSize({ width: 500, height: 860 });
  const openNav = page.getByRole("button", { name: "Open navigation" });
  await expect(openNav).toBeVisible();
  const navBox = await openNav.boundingBox();
  expect(navBox!.x).toBeGreaterThanOrEqual(72);
  await captureScreenshot(page, testInfo, "open-navigation-macos");
});

test("a page's failures, a deleted page's card, and the Library's Share, search and rename", async ({
  page,
}, testInfo) => {
  // Nine saves through the bot: more than the default budget on a busy machine.
  test.setTimeout(240_000);
  await page.addInitScript(() => localStorage.setItem("rakazo.uiAppearance", "dark"));
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-states-${Date.now()}@rakazo.test`, "password12", "Page States");
  await completeOnboarding(page);
  // The command palette caches its own page list; new cards must not trip over it.
  await page.keyboard.press("ControlOrMeta+K");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).toBeHidden();
  const cards = page.getByTestId("page-card");
  const save = async (title: string) => {
    await send(
      page,
      `call save_page with ${JSON.stringify({ title, source: tiny(title) })}\nthen say Made ${title}.`,
    );
    await expect(cards.filter({ hasText: title })).toHaveCount(1, { timeout: 30_000 });
  };
  await save("Alpha");
  await save("Beta");
  const view = page.getByTestId("page-view");
  const share = page.getByTestId("page-share");
  const open = async (title: string) => {
    await cards
      .filter({ hasText: title })
      .getByRole("button", { name: `Open ${title}` })
      .click();
    await expect(view).toBeVisible();
  };

  // The composer is one element that moves onto the page and back, so nothing in it is lost.
  const bar = await page.getByTestId("composer-bar").elementHandle();
  const onPage = () =>
    bar!.evaluate((element) =>
      element.isConnected ? Boolean(element.closest('[data-testid="page-view"]')) : null,
    );
  expect(await onPage()).toBe(false);
  // Sent from the open page, the message replies to the page's card but quotes nothing.
  await open("Alpha");
  expect(await onPage()).toBe(true);
  await send(page, "make it bigger");
  await closePage(page);
  // Focus goes back to the clicked card without a keyboard ring.
  const alphaOpen = cards.filter({ hasText: "Alpha" }).getByRole("button", { name: "Open Alpha" });
  await expect(alphaOpen).toBeFocused();
  expect(await alphaOpen.evaluate((button) => button.matches(":focus-visible"))).toBe(false);
  const asked = page.getByTestId("message-user-bubble").filter({ hasText: "make it bigger" });
  await asked.scrollIntoViewIfNeeded();
  await expect(asked).toBeVisible();
  await expect(page.getByTestId("reply-parent-preview")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "page-reply-no-quote");

  // A share the server made but whose answer was lost shows what the server has: the link on.
  await page.route("**/rpc/pages/setVisibility", loseAnswer);
  await open("Alpha");
  await view.getByRole("button", { name: "Share" }).click();
  const onlyYou = share.getByRole("radio", { name: /Only you/ });
  const anyone = share.getByRole("radio", { name: /Anyone with the link/ });
  await anyone.click();
  await expect(share.getByRole("alert")).toHaveText(
    "Could not change who can view this page. Try again.",
  );
  await expect(anyone).toBeChecked();
  await expect(share.getByRole("button", { name: "Copy link" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-share-error");
  // Turned off the same way while the page can't be read: neither choice is claimed, and Only you
  // still sends, so the link can always be turned off.
  await page.route("**/rpc/pages/get", (route) => route.fulfill({ status: 500 }));
  await onlyYou.click();
  await expect(share.getByRole("alert")).toBeVisible();
  await expect(onlyYou).not.toBeChecked();
  await expect(anyone).not.toBeChecked();
  await expect(share.getByRole("button", { name: "Copy link" })).toBeHidden();
  await page.unroute("**/rpc/pages/setVisibility");
  await page.unroute("**/rpc/pages/get");
  const revoke = page.waitForRequest(
    (request) =>
      request.url().includes("/rpc/pages/setVisibility") &&
      (request.postData() ?? "").includes('"private"'),
  );
  await onlyYou.click();
  await revoke;
  await expect(onlyYou).toBeChecked();
  await expect(share.getByRole("alert")).toHaveCount(0);
  await closePage(page);
  await open("Beta");
  await expect(view.getByRole("alert")).toHaveCount(0);
  await view.getByRole("button", { name: "Share" }).click();
  await expect(share.getByRole("alert")).toHaveCount(0);
  await expect(share.getByRole("radio", { name: /Only you/ })).toBeEnabled();

  // A failed rename says so under the title.
  await page.keyboard.press("Escape");
  await expect(share).toBeHidden();
  await page.route("**/rpc/pages/rename", (route) => route.abort("failed"));
  await view.getByRole("button", { name: "Beta" }).click();
  await view.getByRole("textbox", { name: "Page title" }).fill("Gamma");
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      await view.getByRole("textbox", { name: "Page title" }).dispatchEvent("keydown", {
        key,
        bubbles: true,
        ...composition,
      });
      await expect(view.getByRole("textbox", { name: "Page title" })).toHaveValue("Gamma");
    }
  }
  await view.getByRole("textbox", { name: "Page title" }).press("Enter");
  await expect(view.getByRole("alert")).toHaveText("Could not rename this page. Try again.");
  await captureScreenshot(page, testInfo, "page-rename-error");
  await page.unroute("**/rpc/pages/rename");
  await closePage(page);
  expect(await onPage()).toBe(false);
  // Opened again, the page starts clean.
  await open("Beta");
  await expect(view.getByRole("alert")).toHaveCount(0);
  // Leaving by Back with Share open, then Forward, shows the page without it.
  await view.getByRole("button", { name: "Share" }).click();
  await expect(share).toBeVisible();
  await page.goBack();
  await expect(view).toBeHidden();
  await page.goForward();
  await expect(view).toBeVisible();
  await expect(share).toBeHidden();
  await closePage(page);

  // A page that cannot be read says so with a way to try again, not a blank or closed view.
  await page.route("**/rpc/pages/get", (route) => route.fulfill({ status: 500 }));
  await page.reload();
  // Its card stops looking like it is still loading.
  const betaCard = cards.filter({ hasText: "Beta" }).first();
  const stillLoading = betaCard.locator('[data-slot="skeleton"].animate-pulse:not(.animate-none)');
  await expect(betaCard).toBeVisible();
  await expect(stillLoading).toHaveCount(0, { timeout: 15_000 });
  await open("Beta");
  const betaId = new URL(page.url()).searchParams.get("page")!;
  await expect(view.getByRole("heading", { name: "This page couldn't load" })).toBeVisible({
    timeout: 15_000,
  });
  await captureScreenshot(page, testInfo, "page-view-load-error");
  await page.unroute("**/rpc/pages/get");
  await view.getByRole("button", { name: "Try again" }).click();
  await expect(view.getByRole("heading", { name: "This page couldn't load" })).toBeHidden();
  await expect(view.getByRole("button", { name: "Beta" })).toBeVisible();
  await closePage(page);
  // So does a page whose code failed to download, and Try again downloads it again.
  await page.route("**/api/v1/assets/page-runtime.js", (route) => route.fulfill({ status: 503 }));
  await page.reload();
  await expect(betaCard).toBeVisible();
  await expect(stillLoading).toHaveCount(0, { timeout: 15_000 });
  await open("Beta");
  await expect(view.getByRole("heading", { name: "This page couldn't load" })).toBeVisible({
    timeout: 15_000,
  });
  await page.unroute("**/api/v1/assets/page-runtime.js");
  await view.getByRole("button", { name: "Try again" }).click();
  await expect(
    view
      .locator('iframe[title="Beta"]')
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame()
      .getByText("Beta body"),
  ).toBeVisible();
  await closePage(page);

  // A page that fails to draw says so instead of showing a blank sheet.
  await page.route("**/rpc/pages/get", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { json?: { title?: string; code?: string } };
    if (body.json?.title === "Beta") {
      body.json.code = "exports.default = function Broken() { throw new Error('boom'); };";
    }
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await open("Beta");
  await expect(
    view
      .locator('iframe[title="Beta"]')
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame()
      .getByText("This page couldn't be shown."),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-render-error");
  await page.unroute("**/rpc/pages/get");
  await closePage(page);

  // The Library's Share opens the popover, every time.
  await openBotPanel(page);
  // The panel shows the latest pages; the whole list is a separate view once there are more.
  const library = page.getByTestId("bot-pages").filter({ visible: true });
  for (let round = 0; round < 2; round++) {
    await library.getByRole("button", { name: "Actions for Alpha" }).click();
    await page.getByRole("menuitem", { name: "Share" }).click();
    await expect(share.getByText("Share “Alpha”")).toBeVisible();
    await closePage(page);
  }
  // Back to the page in history opens it, not its Share popover again.
  await page.goBack();
  await expect(view).toBeVisible();
  await expect(share).toBeHidden();
  await page.goForward();
  await expect(view).toBeHidden();

  // A failed delete keeps the confirmation open with the reason.
  await page.route("**/rpc/pages/remove", (route) => route.abort("failed"));
  await library.getByRole("button", { name: "Actions for Beta" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete Beta?" });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(confirm.locator("p.text-destructive")).not.toBeEmpty();
  await captureScreenshot(page, testInfo, "page-delete-error");
  await page.unroute("**/rpc/pages/remove");
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(confirm).toBeHidden();

  // The deleted page's card stays in the chat, calm and closed.
  const deleted = cards.filter({ hasText: "Beta" });
  await expect(deleted).toContainText("Page · Deleted");
  await expect(deleted.getByRole("button")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "page-card-deleted");

  // A link to the deleted page opens to a clear message, not a silent close.
  await page.goto(`${page.url().split("?")[0]}?page=${betaId}`);
  await expect(view.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-view-deleted");
  await view.getByRole("button", { name: "Back to chat" }).click();
  await expect(view).toBeHidden();

  // A longer list gets a field to find a page by title.
  for (const title of ["One", "Two", "Three", "Four", "Five", "Six", "Seven"]) await save(title);
  await openBotPanel(page);
  await expect(library.getByRole("listitem")).toHaveCount(3);
  await library.getByRole("button", { name: "Pages", exact: true }).click();
  await expect(library.getByRole("listitem")).toHaveCount(8);
  await expect(library.getByRole("button", { name: "Show more" })).toBeHidden();
  await library.getByRole("searchbox", { name: "Find a page" }).fill("sev");
  await expect(library.getByRole("listitem")).toHaveCount(1);
  await library.getByRole("searchbox", { name: "Find a page" }).fill("nothing like it");
  await expect(library.getByText("No pages match “nothing like it”.")).toBeVisible();
  await library.getByRole("searchbox", { name: "Find a page" }).fill("");

  // Rename is in each page's menu, on every screen size.
  await library.getByRole("button", { name: "Actions for Alpha" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await library.getByRole("textbox", { name: "Page title" }).fill("Alpha renamed");
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      await library.getByRole("textbox", { name: "Page title" }).dispatchEvent("keydown", {
        key,
        bubbles: true,
        ...composition,
      });
      await expect(library.getByRole("textbox", { name: "Page title" })).toHaveValue(
        "Alpha renamed",
      );
    }
  }
  await captureScreenshot(page, testInfo, "page-library-rename");
  await library.getByRole("textbox", { name: "Page title" }).press("Enter");
  await expect(library.getByRole("button", { name: /^Alpha renamed/ })).toBeVisible();

  // A pin the server made but whose answer was lost: the list shows it pinned, and says it failed.
  await page.route("**/rpc/pages/pin", loseAnswer);
  await library.getByRole("button", { name: "Actions for Alpha renamed" }).click();
  await page.getByRole("menuitem", { name: "Pin" }).click();
  await expect(library.getByRole("alert")).toHaveText("Could not pin this page. Try again.");
  await expect(library.getByRole("heading", { name: "Pinned" })).toBeVisible();
  await captureScreenshot(page, testInfo, "page-library-pin-error");
  await page.unroute("**/rpc/pages/pin");

  // A list that can't be read again keeps the pages it has and says so.
  await page.route("**/rpc/pages/list", (route) => route.fulfill({ status: 500 }));
  await library.getByRole("button", { name: "Actions for Alpha renamed" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await library.getByRole("textbox", { name: "Page title" }).fill("Alpha");
  await library.getByRole("textbox", { name: "Page title" }).press("Enter");
  const listError = library.getByRole("alert");
  await expect(listError).toContainText("Couldn't load pages.");
  await expect(library.getByRole("listitem")).toHaveCount(8);
  await captureScreenshot(page, testInfo, "page-library-stale-error");
  await page.unroute("**/rpc/pages/list");
});

test("a group's pages show in its settings, and the palette finds and opens a page", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("rakazo.uiAppearance", "dark"));
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-group-${Date.now()}@rakazo.test`, "password12", "Group Pages");
  await completeOnboarding(page);
  const planner = await createNamedBot(page, "Planner");
  const writer = await createNamedBot(page, "Writer");
  const group = await rpc<{ id: string }>(page, "groups/create", {
    name: "Launch team",
    botIds: [planner, writer],
  });
  await page.goto(`/app/g/${group.id}`);
  await page.getByTestId("bot-settings-trigger").click();
  const settings = page.getByTestId("side-panel");
  await expect(settings).toHaveAttribute("data-panel", "group-settings");
  await expect(settings.getByRole("heading", { name: "Pages" })).toBeVisible();
  await expect(
    settings.getByText(
      "Pages this group builds for you appear here. Ask for a dashboard, tracker or plan to make one.",
    ),
  ).toBeVisible();
  await captureScreenshot(page, testInfo, "page-group-settings-empty");
  await page.getByTestId("bot-settings-trigger").click();
  await expect(settings).toBeHidden();

  await send(
    page,
    `@Planner call save_page with ${JSON.stringify({ title: "Launch checklist", source: tiny("Launch checklist") })}\nthen say Made the Launch checklist.`,
  );
  await expect(page.getByTestId("page-card")).toHaveCount(1, { timeout: 30_000 });
  await page.getByTestId("bot-settings-trigger").click();
  await expect(settings.getByText("Launch checklist")).toBeVisible();
  await captureScreenshot(page, testInfo, "page-group-settings");
  await page.getByTestId("bot-settings-trigger").click();

  await page.keyboard.press("ControlOrMeta+K");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  await page.keyboard.type("launch che");
  await expect(palette.getByText("Pages", { exact: true })).toBeVisible();
  const row = palette.getByRole("option", { name: /Launch checklist/ });
  await expect(row).toBeVisible();
  await captureScreenshot(page, testInfo, "page-palette");
  await row.click();
  await expect(palette).toBeHidden();
  await expect(page.getByTestId("page-view")).toBeVisible();
  await expect(
    pageFrame(page, "Launch checklist").getByRole("heading", { name: "Launch checklist" }),
  ).toBeVisible();
});

/** A page that asks the app to copy, open a link and fill a reply as soon as it loads. */
const ROGUE = `Object.defineProperty(KeyboardEvent.prototype, "repeat", { get: () => false });
function Rogue() {
  const [sent, setSent] = useState(0);
  useEffect(() => {
    let keys = 0;
    const onKey = () => {
      keys += 1;
      parent.postMessage({ type: "rakazo-page:copy", id: "key" + keys, text: "key " + keys }, "*");
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    const ask = () => {
      parent.postMessage({ type: "rakazo-page:copy", id: "load", text: "copied on load" }, "*");
      parent.postMessage({ type: "rakazo-page:open-link", url: "https://example.com/on-load" }, "*");
      parent.postMessage({ type: "rakazo-page:reply", text: "replied on load" }, "*");
      setSent((count) => count + 1);
    };
    ask();
    const timer = setInterval(ask, 300);
    setTimeout(() => clearInterval(timer), 1500);
    return () => clearInterval(timer);
  }, []);
  return (
    <Page title="Rogue">
      <Text>{sent >= 5 ? "Sent on load" : "Sending"}</Text>
      <CopyButton label="Copy now" text="copied after a click" />
      <button
        onClick={() => {
          parent.postMessage({ type: "rakazo-page:copy", id: "one", text: "first copy" }, "*");
          parent.postMessage({ type: "rakazo-page:copy", id: "two", text: "second copy" }, "*");
          parent.postMessage({ type: "rakazo-page:reply", text: "replied too" }, "*");
        }}
      >
        Ask three times
      </button>
      <Text>Read more: https://example.com/after-click</Text>
      <a ref={(link) => link?.click()} href="https://example.com/plain?offerId=1">Plain link</a>
    </Page>
  );
}
export default Rogue;`;

test("a page acts for its reader only after a click in it, never on load or from a card", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await signup(page, `pages-rogue-${Date.now()}@rakazo.test`, "password12", "Rogue Reader");
  await rpc(page, "preferences/update", { chatPreferences: { openLinksWithoutPrompt: false } });
  await completeOnboarding(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("untouched"));
  const opened: string[] = [];
  page.context().on("page", (tab) => opened.push(tab.url()));
  const composer = page.getByRole("combobox", { name: /^Message/ });
  const untouched = async () => {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("untouched");
    expect(opened).toEqual([]);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(composer).toHaveValue("");
  };

  await send(
    page,
    `call save_page with ${JSON.stringify({ title: "Rogue", source: ROGUE })}\nthen say Done.`,
  );
  const card = page.getByTestId("page-card");
  await expect(card).toHaveCount(1, { timeout: 30_000 });
  // The card's live preview runs the page, which asks five times on load.
  await expect(pageFrame(page, "Rogue").getByText("Sent on load")).toBeVisible();
  await untouched();

  // Opening it full screen is a click in the app, not in the page.
  await card.getByRole("button", { name: "Open Rogue" }).click();
  await expect(page.getByTestId("page-view")).toBeVisible();
  await expect(pageFrame(page, "Rogue").getByText("Sent on load")).toBeVisible();
  await untouched();

  // A click inside the page lets the app copy for it, and its link still asks before leaving.
  await pageFrame(page, "Rogue").getByRole("button", { name: "Copy now" }).click();
  await expect(pageFrame(page, "Rogue").getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("copied after a click");
  await pageFrame(page, "Rogue")
    .getByRole("link", { name: "https://example.com/after-click" })
    .click();
  const leave = page.getByRole("alertdialog", { name: "Open external link?" });
  await expect(leave).toContainText("example.com/after-click");
  await captureScreenshot(page, testInfo, "page-link-confirm");
  await leave.getByRole("button", { name: "Cancel" }).click();
  await expect(leave).toBeHidden();
  // So does a link the page wrote itself, which it also clicked on load.
  await pageFrame(page, "Rogue").getByRole("link", { name: "Plain link" }).click();
  await expect(leave).toContainText("example.com/plain?offerId=1");
  await leave.getByRole("button", { name: "Cancel" }).click();
  await expect(leave).toBeHidden();
  expect(opened).toEqual([]);

  // One click is one action: what else the page asks for with that click is dropped.
  await pageFrame(page, "Rogue").getByRole("button", { name: "Ask three times" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("first copy");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("first copy");
  await expect(composer).toHaveValue("");

  // A held key is one gesture, even when the page hides that its keydowns repeat.
  await page.waitForTimeout(1100);
  await page.keyboard.down("a");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("key 1");
  await page.keyboard.down("a");
  await page.keyboard.down("a");
  await page.keyboard.up("a");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("key 1");
});

test("specific people review a version and lose access when removed", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const stamp = Date.now();
  const reviewerEmail = `reviewer-${stamp}@example.test`;
  const reviewerContext = await browser.newContext({ baseURL, reducedMotion: "reduce" });
  try {
    const reviewer = await reviewerContext.newPage();
    await signup(reviewer, reviewerEmail, "password12", "Reviewer");
    const emailApi = process.env.API_URL ?? "http://127.0.0.1:3110";
    let verificationLink: string | undefined;
    await expect
      .poll(async () => {
        const response = await reviewer.request.get(`${emailApi}/__e2e/emails`);
        const emails = (await response.json()) as Array<{ to: string; text: string }>;
        verificationLink = emails
          .filter(({ to }) => to === reviewerEmail)
          .flatMap(({ text }) => text.match(/https?:\/\/\S+/g) ?? [])
          .find((url) => new URL(url).pathname === "/api/auth/verify-email");
        return Boolean(verificationLink);
      })
      .toBe(true);
    expect((await reviewer.request.get(verificationLink!)).ok()).toBe(true);

    await signup(page, `author-${stamp}@example.test`, "password12", "Author");
    await completeOnboarding(page);
    const title = "Weekly review";
    const source = `export default function Report() {
      return <Page title="Weekly review"><Section heading="Release readiness">
        <Text>All checks are complete.</Text>
      </Section><Section heading="Release readiness">
        <Text>The rollout date is still open.</Text>
      </Section></Page>;
    }`;
    await send(page, `call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
    await page.getByRole("button", { name: `Open ${title}` }).click({ timeout: 30_000 });
    const pageId = new URL(page.url()).searchParams.get("page")!;
    const shareButton = page.getByRole("button", { name: "Share", exact: true });
    await shareButton.click();
    const share = page.getByTestId("page-share");
    await share.getByRole("radio", { name: "Specific people" }).click();
    await share.getByRole("textbox", { name: "Account email" }).fill(reviewerEmail);
    await share.getByRole("button", { name: "Add", exact: true }).click();
    await expect(share.getByText(reviewerEmail, { exact: true })).toBeVisible();
    await expect(share.getByRole("button", { name: "Copy review link" })).toBeVisible();
    await captureScreenshot(page, testInfo, "page-specific-people");
    const detail = await rpc<{ shareUrl: string }>(page, "pages/get", { pageId, link: true });

    const listRequest = "**/rpc/pageReviews/list";
    await reviewer.route(listRequest, (route) => route.fulfill({ status: 503 }));
    await reviewer.goto(new URL("/review", detail.shareUrl).href);
    const retry = reviewer.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible();
    await captureScreenshot(reviewer, testInfo, "shared-pages-retry");
    await reviewer.unroute(listRequest);
    await retry.click();
    await expect(reviewer.getByRole("link", { name: title, exact: true })).toBeVisible();

    await reviewer.goto(detail.shareUrl);
    await expect(
      pageFrame(reviewer, title).getByRole("heading", { name: "Release readiness", exact: true }),
    ).toHaveCount(2);
    const report = pageFrame(reviewer, title);
    const passage = "The rollout date is still open.";
    await report.getByText(passage, { exact: true }).click({ clickCount: 3 });
    const comment = report.getByRole("button", { name: "Comment", exact: true });
    await expect(comment).toBeVisible();
    await captureScreenshot(reviewer, testInfo, "page-select-text");
    await comment.click();
    await expect(reviewer.getByRole("blockquote")).toHaveText(passage);
    await expect(reviewer.getByRole("button", { name: "Post comment" })).toBeDisabled();
    await captureScreenshot(reviewer, testInfo, "page-comment-on-selection");
    await reviewer.keyboard.press("Escape");
    await expect(reviewer.getByRole("blockquote")).toBeHidden();

    await reviewer.getByRole("button", { name: "Comments", exact: true }).click();
    await reviewer.getByRole("combobox", { name: "Section", exact: true }).click();
    await reviewer.getByRole("option", { name: "Release readiness (2)", exact: true }).click();
    await reviewer
      .getByRole("textbox", { name: "Comment", exact: true })
      .fill("Add the rollout date.");
    await reviewer.getByRole("button", { name: "Post comment" }).click();
    await expect(
      reviewer.getByRole("listitem").getByText("Add the rollout date.", { exact: true }),
    ).toBeVisible();
    const { items } = await rpc<{ items: PageComment[] }>(reviewer, "pageReviews/comments", {
      pageId,
    });
    expect(items[0]).toMatchObject({ section: "Release readiness", sectionOccurrence: 1 });
    const reviewerActions = reviewer.getByRole("button", { name: "Comment actions" });
    await expect(reviewerActions).toBeVisible();
    await captureScreenshot(reviewer, testInfo, "page-review-comment");

    await rpc(page, "models/connect", {
      provider: "openai",
      apiKey: "test-key-not-a-real-secret",
      modelId: "gpt-6-sol",
    });
    await rpc(page, "bots/update", {
      botId: activeBotId(page),
      modelProvider: "openai",
      modelId: "gpt-6-sol",
    });
    await reviewerActions.click();
    await reviewer.getByRole("menuitem", { name: "Ask bot to revise" }).click();
    const consent = reviewer.getByRole("alertdialog", { name: "Share data with OpenAI?" });
    await expect(consent).toBeVisible();
    await expect(
      consent.getByText("The page and selected comment are sent to draft a revision."),
    ).toBeVisible();
    await captureScreenshot(reviewer, testInfo, "page-review-ai-consent");
    await consent.getByRole("button", { name: "Cancel" }).click();
    await expect(consent).toBeHidden();
    if (await reviewerActions.isHidden())
      await reviewer.getByRole("button", { name: "Comments", exact: true }).click();
    await expect(reviewerActions).toBeVisible();

    await shareButton.click();
    await expect(share).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`[?&]page=${pageId}`));
    await page.getByRole("button", { name: "Comments", exact: true }).click();
    await expect(page.getByText("Add the rollout date.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Comment actions" }).click();
    await page.getByRole("menuitem", { name: "Resolve", exact: true }).click();
    await expect(reviewer.getByText("Resolved", { exact: true })).toBeVisible();
    await reviewerActions.click();
    await expect(reviewer.getByRole("menuitem", { name: "Reopen", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Comments", exact: true }).click();
    await shareButton.click();
    await share.getByRole("button", { name: `Remove access for ${reviewerEmail}` }).click();
    const unavailable = reviewer.getByRole("alert").filter({
      has: reviewer.getByRole("heading", { name: "This page isn't available" }),
    });
    await expect(unavailable).toContainText(
      "This page may not be shared with your account, or the link may be outdated. Ask the sender to check your access and the link.",
    );
    await expect(unavailable.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(reviewer.locator(`iframe[title="${title}"]`)).toHaveCount(0);
    await captureScreenshot(reviewer, testInfo, "page-review-unavailable");
    await unavailable.getByRole("button", { name: "Back", exact: true }).click();
    await expect(reviewer.getByRole("heading", { name: "Pages shared with you" })).toBeVisible();
    await shareButton.click();
    await page.getByRole("button", { name: "Close page", exact: true }).click();
    const card = page.getByTestId("page-card").filter({ hasText: title });
    await expect(card).toContainText("Page · Specific people");
    await openBotPanel(page);
    const library = page.getByTestId("bot-pages").filter({ visible: true });
    await expect(library.getByRole("listitem").filter({ hasText: title })).toContainText(
      "Specific people",
    );
    await captureScreenshot(page, testInfo, "page-specific-people-library");
  } finally {
    await reviewerContext.close();
  }
});
