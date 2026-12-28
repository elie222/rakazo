import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FrameLocator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { pageViewerDocument } from "@rakazo/core/page-viewer";
import { pageViewerCode } from "@rakazo/page-kit/compile";
import { buildMapRuntime, buildPageRuntime } from "@rakazo/page-kit/runtime-build";
import { PREVIEW_CSP } from "../../src/components/messages/SandboxedHtmlViewer";

const HOST = "http://map-host.test";
let runtime = "";
let library = "";
test.beforeAll(async () => {
  [runtime, library] = await Promise.all([buildPageRuntime(), buildMapRuntime()]);
});
test.use({ viewport: { width: 700, height: 800 }, reducedMotion: "reduce", hasTouch: true });

const varint = (value: number): number[] =>
  value < 128 ? [value] : [(value % 128) | 128, ...varint(Math.floor(value / 128))];
const field = (tag: number, value: number | number[] | string): number[] => {
  if (typeof value === "number") return [tag << 3, ...varint(value)];
  const bytes = typeof value === "string" ? [...Buffer.from(value)] : value;
  return [(tag << 3) | 2, ...varint(bytes.length), ...bytes];
};
const zigzag = (value: number) => varint(value < 0 ? -value * 2 - 1 : value * 2);
/** One street across the tile and further down again, named in two languages, in the vector tile format. */
const STREET = Buffer.from(
  field(3, [
    ...field(15, 2),
    ...field(1, "streets"),
    ...field(2, [
      ...field(2, [0, 0, 1, 1]),
      ...field(3, 2),
      ...field(4, [
        9,
        ...zigzag(0),
        ...zigzag(2048),
        10,
        ...zigzag(4096),
        ...zigzag(0),
        ...[9, ...zigzag(-4096), ...zigzag(1434), 10, ...zigzag(4096), ...zigzag(0)],
      ]),
    ]),
    ...field(3, "name"),
    ...field(3, "name:ar"),
    ...field(4, field(1, "Main Street")),
    ...field(4, field(1, "شارع")),
    ...field(5, 4096),
  ]),
);
const STYLE = {
  version: 8,
  glyphs: "map://light/font/{fontstack}/{range}",
  metadata: { attribution: '<a href="https://example.com">Fake map</a><script>1</script>' },
  sources: {
    streets: { type: "vector", maxzoom: 14, tiles: ["map://light/tile/streets/{z}/{x}/{y}"] },
  },
  layers: [
    { id: "land", type: "background", paint: { "background-color": "#e9e6dd" } },
    {
      id: "street",
      type: "line",
      source: "streets",
      "source-layer": "streets",
      paint: { "line-color": "#ff0000", "line-width": 12 },
    },
    {
      id: "names",
      type: "symbol",
      source: "streets",
      "source-layer": "streets",
      layout: { "text-field": "{name}", "text-font": ["Fake"], "symbol-placement": "line" },
    },
  ],
};

const PARKS = `[
  { lat: 33.7205, lng: -116.405, label: "Cahuilla Hills Park", category: "Hike", detail: "7:30 AM. ${"Bring water. ".repeat(20)}" },
  { lat: 33.719, lng: -116.388, label: "Shadow Mountain Golf Club", category: "Golf" },
  { lat: 33.719, lng: -116.388, label: "Golf shop", category: "Golf" },
]`;

type Files = (file: string) => { status?: number; body?: string | Buffer };

/** The page in the app's own viewer shell and policy, with a stand-in for the app around it. */
async function openMap(
  page: Page,
  {
    map,
    more = "",
    lang = "en",
    files = () => ({}),
  }: { map: string; more?: string; lang?: string; files?: Files },
) {
  const asked: string[] = [];
  const outside: string[] = [];
  const shell = await readFile(path.join(import.meta.dirname, "../../public/html-viewer.html"));
  const document = pageViewerDocument({
    runtime,
    code: pageViewerCode(
      `export default function Trip() {
        return <Page title="Saturday" lang="${lang}">${map}{Array.from({ length: 30 }, (_, line) => <Text key={line}>Line {line}</Text>)}</Page>;
      }
      ${more}`,
    ),
    theme: "light",
    errorTitle: "Error",
  });
  const html = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">${document}`;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== HOST) {
      outside.push(url.href);
      return route.abort();
    }
    if (url.pathname === "/viewer") return route.fulfill({ contentType: "text/html", body: shell });
    if (url.pathname === "/map") {
      const file = url.searchParams.get("file")!;
      asked.push(file);
      const { status = 200, body } = files(file);
      const usual =
        file === "library"
          ? library
          : file === "light"
            ? JSON.stringify(STYLE)
            : file.startsWith("light/tile/")
              ? STREET
              : "";
      return route.fulfill({ status, body: body ?? usual });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<body style="margin:0"><iframe src="/viewer" sandbox="allow-scripts allow-modals" style="width:100%;height:790px;border:0"></iframe><script>
        const frame = document.querySelector("iframe");
        frame.onload = () => frame.contentWindow.postMessage(${JSON.stringify(html).replaceAll("<", "\\u003c")}, "*");
        addEventListener("message", async ({ data }) => {
          if (data.type !== "rakazo-page:map") return;
          const response = await fetch("/map?file=" + encodeURIComponent(data.file));
          const result = response.ok ? { body: await response.arrayBuffer() } : { off: response.status === 404 };
          frame.contentWindow.postMessage({ type: "rakazo-page:map-answer", id: data.id, ...result }, "*");
        });
      </script>`,
    });
  });
  await page.goto(HOST);
  const frame = page.frameLocator("iframe").frameLocator("iframe");
  await expect(frame.getByText("Line 0")).toBeVisible();
  return { frame, asked, outside };
}

const pins = (frame: FrameLocator) => frame.locator(".rk-map-pin");
const left = async (frame: FrameLocator, pin = 0) => (await pins(frame).nth(pin).boundingBox())!.x;

const apart = async (frame: FrameLocator) => (await left(frame, 1)) - (await left(frame, 0));

/** How many red street pixels the map shows. */
const street = (frame: FrameLocator) =>
  frame.locator("canvas.maplibregl-canvas").evaluate((canvas: HTMLCanvasElement) => {
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d")!;
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let red = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (data[at]! > 200 && data[at + 1]! < 60 && data[at + 2]! < 60) red += 1;
    }
    return red;
  });

for (const lang of ["en", "ar"]) {
  test(`a page map shows streets, pins and every place (${lang})`, async ({ page }, testInfo) => {
    const { frame, asked, outside } = await openMap(page, {
      map: `<PlaceMap markers={${PARKS}} />`,
      lang,
    });
    await expect.poll(() => street(frame)).toBeGreaterThan(500);
    // Arabic letters are drawn joined, so their joined forms are the ones asked for.
    const arabic = "light/font/Fake/65024-65279";
    if (lang === "ar") await expect.poll(() => asked).toContain(arabic);
    else expect(asked).toContain("light/font/Fake/0-255");
    if (lang === "en") expect(asked).not.toContain(arabic);
    // The credit is text, and the map is never mirrored.
    await expect(frame.locator("figcaption")).toHaveText("Fake map1");
    expect(await left(frame, 0)).toBeLessThan(await left(frame, 1));

    // Two places on one spot are both in the list, and a long detail stays there whole.
    await expect(frame.locator(".rk-row")).toHaveCount(3);
    await expect(frame.locator(".rk-row").first()).toContainText("Bring water. Bring water.");
    await pins(frame).first().focus();
    await page.keyboard.press("Enter");
    const popup = frame.locator(".maplibregl-popup");
    await expect(popup).toHaveText("Cahuilla Hills ParkHike");
    const card = (await frame.locator(".rk-map-card").boundingBox())!;
    const shown = (await popup.boundingBox())!;
    expect(shown.y).toBeGreaterThanOrEqual(card.y);
    expect(shown.y + shown.height).toBeLessThanOrEqual(card.y + card.height);
    const screenshot = testInfo.outputPath(`page-map-${lang}.png`);
    await frame.locator(".rk-map").screenshot({ path: screenshot, caret: "hide" });
    await testInfo.attach(`page-map-${lang}`, { contentType: "image/png", path: screenshot });
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);

    const before = await left(frame);
    await page.mouse.move(card.x + 60, card.y + card.height - 30);
    await page.mouse.down();
    await page.mouse.move(card.x + 120, card.y + card.height - 30, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await left(frame)) - before).toBeGreaterThan(50);
    expect(outside).toEqual([]);
  });
}

test("one finger moves the map sideways and scrolls the page, two fingers zoom", async ({
  page,
}) => {
  const { frame } = await openMap(page, { map: `<PlaceMap markers={${PARKS}} />` });
  await expect.poll(() => street(frame)).toBeGreaterThan(500);
  const touch = await page.context().newCDPSession(page);
  const card = (await frame.locator(".rk-map-card").boundingBox())!;
  const at = { x: card.x + card.width / 2, y: card.y + card.height / 2 + 60 };
  const frames = (count: number) =>
    page.evaluate(async (left) => {
      while (left--) await new Promise(requestAnimationFrame);
    }, count);
  const swipe = async (from: { x: number; y: number }[], to: { x: number; y: number }[]) => {
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: from });
    for (let step = 1; step <= 10; step += 1) {
      const touchPoints = from.map((point, finger) => ({
        x: point.x + ((to[finger]!.x - point.x) * step) / 10,
        y: point.y + ((to[finger]!.y - point.y) * step) / 10,
      }));
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints });
      await frames(1);
    }
    // The fingers rest before they lift, so the map does not glide on.
    await frames(15);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  const top = async () => (await frame.locator(".rk-map-card").boundingBox())!.y;

  const [first, wide] = [await left(frame), await apart(frame)];
  await swipe([at], [{ x: at.x + 80, y: at.y + 8 }]);
  await expect.poll(async () => (await left(frame)) - first).toBeGreaterThan(60);
  expect(await top()).toBeCloseTo(card.y, 0);

  // Apart by the same amount on both sides: the map grows where it is instead of jumping.
  const middle = ((await left(frame, 0)) + (await left(frame, 1))) / 2;
  await swipe(
    [
      { x: middle - 40, y: at.y },
      { x: middle + 40, y: at.y },
    ],
    [
      { x: middle - 80, y: at.y },
      { x: middle + 80, y: at.y },
    ],
  );
  await expect.poll(() => apart(frame)).toBeGreaterThan(wide * 1.5);
  const grown = ((await left(frame, 0)) + (await left(frame, 1))) / 2;
  expect(Math.abs(grown - middle)).toBeLessThan(40);

  const still = await left(frame);
  await swipe([at], [{ x: at.x + 5, y: at.y - 100 }]);
  await expect.poll(async () => card.y - (await top())).toBeGreaterThan(60);
  expect(Math.abs((await left(frame)) - still)).toBeLessThan(2);
});

test("a world trip and a route over the date line are drawn", async ({ page }) => {
  const { frame } = await openMap(page, {
    map: `<PlaceMap markers={[
      { lat: 35.68, lng: 139.69, label: "Tokyo" },
      { lat: 21.3, lng: -157.86, label: "Honolulu" },
      { lat: 37.77, lng: -122.42, label: "San Francisco" },
    ]} routes={[{ points: [[35.68, 139.69], [21.3, -157.86], [37.77, -122.42]] }]} />`,
  });
  await expect.poll(() => street(frame)).toBeGreaterThan(100);
  const card = (await frame.locator(".rk-map-card").boundingBox())!;
  const xs = [await left(frame, 0), await left(frame, 1), await left(frame, 2)];
  // West to east over the Pacific, all inside the card.
  expect(xs).toEqual([...xs].sort((a, b) => a - b));
  expect(xs[0]!).toBeGreaterThan(card.x);
  expect(xs[2]!).toBeLessThan(card.x + card.width);
});

test("one usable place opens on its street", async ({ page }) => {
  const { frame, asked } = await openMap(page, {
    map: `<PlaceMap markers={[{ lat: 40.7532, lng: -73.9822, label: "Library" }, { label: "Unknown" }]} />`,
  });
  const zooms = () => asked.flatMap((file) => /tile\/streets\/(\d+)/.exec(file)?.[1] ?? []);
  await expect.poll(zooms).toContain("14");
  await expect(pins(frame)).toBeInViewport();
});

test("every map scrolled to is drawn, and comes back as the reader left it", async ({ page }) => {
  const { frame } = await openMap(page, {
    map: `{Array.from({ length: 20 }, (_, day) => <Section key={day} heading={"Day " + (day + 1)}><PlaceMap markers={${PARKS}} /></Section>)}`,
  });
  const maps = frame.locator(".rk-map");
  const canvas = (day: number) => maps.nth(day).locator("canvas");
  await expect(canvas(0)).toBeVisible();
  const wide = async () => {
    const [one, two] = [0, 1].map((pin) => maps.first().locator(".rk-map-pin").nth(pin));
    return (await two!.boundingBox())!.x - (await one!.boundingBox())!.x;
  };
  const before = await wide();
  await maps.first().getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(wide).toBeGreaterThan(before * 1.9);
  const zoomed = await wide();

  for (let day = 1; day < 20; day += 1) {
    await maps.nth(day).scrollIntoViewIfNeeded();
    await expect(canvas(day)).toBeVisible();
    expect(await frame.locator("canvas").count()).toBeLessThanOrEqual(7);
  }
  await expect(canvas(0)).toHaveCount(0);
  // Paper has no blank box for it.
  await page.emulateMedia({ media: "print" });
  const words = (day: number) =>
    maps
      .nth(day)
      .locator(".rk-map-card")
      .evaluate((card) => getComputedStyle(card, "::after").content);
  expect(await words(0)).toContain("A map can't be shown here.");
  expect(await words(19)).toBe("none");
  await page.emulateMedia({ media: null });
  await maps.first().scrollIntoViewIfNeeded();
  await expect(canvas(0)).toBeVisible();
  await expect.poll(wide).toBeCloseTo(zoomed, 0);
  await expect(frame.locator(".rk-map-note")).toHaveCount(0);
});

test("a drawing the browser drops leaves the list and a message", async ({ page }) => {
  const { frame } = await openMap(page, { map: `<PlaceMap markers={${PARKS}} />` });
  await expect.poll(() => street(frame)).toBeGreaterThan(500);
  const lose = (name: "loseContext" | "restoreContext") =>
    frame.locator("canvas").evaluate((canvas: HTMLCanvasElement, call) => {
      const held = window as unknown as { lost?: WEBGL_lose_context };
      held.lost ??= canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
      held.lost[call]();
    }, name);
  await lose("loseContext");
  await expect(frame.locator(".rk-map-note")).toContainText("couldn't load fully");
  await expect(frame.locator(".rk-map-card")).toBeHidden();
  await expect(frame.locator(".rk-row")).toHaveCount(3);
  // A phone gives the drawing back when its app returns.
  await lose("restoreContext");
  await expect(frame.locator(".rk-map-note")).toHaveCount(0);
  await expect.poll(() => street(frame)).toBeGreaterThan(500);
});

test("a reached limit is said, and what is drawn stays", async ({ page }) => {
  let limited = false;
  const { frame } = await openMap(page, {
    map: `<PlaceMap markers={${PARKS}} />`,
    files: () => (limited ? { status: 429 } : {}),
  });
  await expect.poll(() => street(frame)).toBeGreaterThan(500);
  await expect(frame.locator(".rk-map-note")).toHaveCount(0);
  limited = true;
  for (let step = 0; step < 2; step += 1) {
    const wide = await apart(frame);
    await frame.getByRole("button", { name: "Zoom out" }).click();
    await expect.poll(() => apart(frame)).toBeLessThan(wide * 0.51);
  }
  await expect(frame.locator(".rk-map-note")).toContainText("couldn't load fully");
  expect(await street(frame)).toBeGreaterThan(20);
  await expect(pins(frame)).toHaveCount(3);
  await expect(frame.locator(".rk-row")).toHaveCount(3);
});

test("an unreadable tile is said, and the map can change and go", async ({ page }) => {
  const { frame } = await openMap(page, {
    map: `<Places />`,
    more: `function Places() {
      const [step, setStep] = useState(0);
      const places = ${PARKS}.slice(step);
      return <><Button label="Next" onClick={() => setStep(step + 1)} />{step < 2 ? <PlaceMap markers={places} routes={[{ points: [[33.72, -116.4], [33.71, -116.38]] }]} /> : <Text>No map now</Text>}</>;
    }`,
    files: (file) => (file.startsWith("light/tile/") ? { body: "not a tile" } : {}),
  });
  await expect(pins(frame)).toHaveCount(3);
  await expect(frame.locator(".rk-map-note")).toContainText("couldn't load fully");
  await frame.getByRole("button", { name: "Next" }).click();
  await expect(pins(frame)).toHaveCount(2);
  await frame.getByRole("button", { name: "Next" }).click();
  await expect(frame.getByText("No map now")).toBeVisible();
  await expect(frame.getByText("Line 0")).toBeVisible();
});

test("a page's own worker reaches no network", async ({ page }) => {
  const { frame, outside } = await openMap(page, {
    map: `<Button label="Try" onClick={() => {
      const code = 'const tell = (name) => (error) => postMessage(name + (error ? " refused" : " open"));'
        + 'const outcomes = [fetch("https://outside.test/a").then(() => 0, () => 1).then(tell("fetch"))];'
        + 'try { importScripts("https://outside.test/b"); postMessage("import open"); } catch { postMessage("import refused"); }'
        + 'try { const s = new WebSocket("wss://outside.test/c"); s.onopen = () => postMessage("socket open"); s.onerror = () => postMessage("socket refused"); } catch { postMessage("socket refused"); }';
      const worker = new Worker(URL.createObjectURL(new Blob([code])));
      worker.onmessage = ({ data }) => { document.title += "|" + data; };
    }} />`,
  });
  await frame.getByRole("button", { name: "Try" }).click();
  const title = () => frame.locator("html").evaluate((html) => html.ownerDocument.title);
  await expect
    .poll(async () => (await title()).split("|").slice(1).sort())
    .toEqual(["fetch refused", "import refused", "socket refused"]);
  expect(outside).toEqual([]);
});
