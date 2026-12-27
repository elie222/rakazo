import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { PAGE_RUNTIME_PATH, pageLibraryPath } from "@rakazo/core/page-viewer";
import { captureScreenshot, completeOnboarding, signup } from "../helpers/helpers";

// Chrome on Android keeps 8 WebGL drawings at once, on a computer 16.
test.use({
  launchOptions: { args: ["--enable-unsafe-swiftshader", "--max-active-webgl-contexts=8"] },
});

const plain = `export default () => <Page title="Weekly notes"><Text>Three notes this week.</Text></Page>;`;

const drawn = `import * as d3 from "d3";
import * as THREE from "three";
const rows = d3.csvParse("week,orders\\n1,12\\n2,25\\n3,22\\n4,40", (row) => ({ week: +row.week, orders: +row.orders }));
const line = d3.line((row) => row.week * 160 - 120, (row) => 180 - row.orders * 4);
export default function Report() {
  const theme = useTheme();
  const canvas = useRef(null);
  const [network, setNetwork] = useState("");
  useEffect(() => {
    const renderer = new THREE.WebGLRenderer({ canvas: canvas.current, alpha: true });
    renderer.setSize(640, 320, false);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 2, 0.1, 100);
    camera.position.set(2, 2, 3);
    camera.lookAt(0, 0, 0);
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshNormalMaterial()));
    renderer.render(scene, camera);
    d3.json(location.origin + "/health").then(() => setNetwork("open"), () => setNetwork("closed"));
    return () => renderer.dispose();
  }, []);
  return <Page title="Orders and stock">
    <Section heading="Orders by week"><svg viewBox="0 0 640 200"><path d={line(rows)} fill="none" stroke={theme.text.accent} strokeWidth="4" /></svg></Section>
    <Section heading="Stock"><canvas ref={canvas} style={{ width: "100%", aspectRatio: "2" }} /></Section>
    <Text>Network {network}</Text>
  </Page>;
}`;

const scene = `import * as THREE from "three";
export default function Scene() {
  const canvas = useRef(null);
  useEffect(() => {
    const renderer = new THREE.WebGLRenderer({ canvas: canvas.current });
    renderer.setClearColor(0x3366cc);
    renderer.clear();
    return () => renderer.dispose();
  }, []);
  return <Page title="Scene"><canvas ref={canvas} /></Page>;
}`;

async function savePage(page: Page, title: string, source: string) {
  const composer = page.getByRole("combobox", { name: /^Message/ });
  await composer.fill(`call save_page with ${JSON.stringify({ title, source })}\nthen say Done.`);
  await composer.press("Enter");
  await expect(page.getByRole("button", { name: `Open ${title}` })).toBeVisible();
}

test("a page draws with D3 and three.js, and only such a page loads them", async ({
  page,
}, testInfo) => {
  const scripts = new Set<string>();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/assets/page-")) scripts.add(pathname);
  });
  await signup(page, `page-libraries-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  const save = async (title: string, source: string) => {
    await savePage(page, title, source);
    await page.getByRole("button", { name: `Open ${title}` }).click();
    return page
      .locator(`iframe[title="${title}"]`)
      .last()
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame();
  };

  const notes = await save("Weekly notes", plain);
  await expect(notes.getByText("Three notes this week.")).toBeVisible();
  expect([...scripts]).toEqual([PAGE_RUNTIME_PATH]);
  await page.getByRole("button", { name: "Close page" }).click();

  const report = await save("Orders and stock", drawn);
  await expect(report.locator("svg path[stroke]")).toHaveAttribute(
    "d",
    "M40,132L200,80L360,92L520,20",
  );
  // Read after it was shown, as printing does; a WebGL drawing is gone by then unless it is kept.
  await expect
    .poll(() =>
      report.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        const context = copy.getContext("2d")!;
        context.drawImage(canvas, 0, 0);
        return context.getImageData(copy.width / 2, copy.height / 2, 1, 1).data[3];
      }),
    )
    .toBe(255);
  await expect(report.getByText("Network closed")).toBeVisible();
  expect([...scripts].sort()).toEqual(
    [pageLibraryPath("d3"), pageLibraryPath("three"), PAGE_RUNTIME_PATH].sort(),
  );
  await captureScreenshot(page, testInfo, "page-libraries");
});

test("3D previews keep drawing in a chat with more of them than the browser runs", async ({
  page,
}) => {
  await signup(page, `page-scenes-${Date.now()}@rakazo.test`, "password12", "Page Reader");
  await completeOnboarding(page);
  await savePage(page, "Notes", plain);
  const titles = Array.from({ length: 10 }, (_, index) => `Scene ${index}`);
  for (const title of titles) await savePage(page, title, scene);
  const card = (title: string) =>
    page.getByTestId("page-card").filter({ has: page.getByRole("button", { name: title }) });
  const canvas = (title: string) =>
    card(title)
      .locator("iframe")
      .contentFrame()
      .locator("iframe#preview")
      .contentFrame()
      .locator("canvas");
  const lost = () =>
    Promise.all(
      page.frames().map((frame) =>
        frame
          .evaluate(
            () => document.querySelector("canvas")?.getContext("webgl2")?.isContextLost() ?? false,
          )
          // A preview may stop while it is asked.
          .catch(() => false),
      ),
    ).then((frames) => frames.filter(Boolean).length);
  for (const title of [...titles].reverse()) {
    await card(title).scrollIntoViewIfNeeded();
    await expect(canvas(title)).toBeVisible();
    expect(await lost()).toBe(0);
  }
  await card("Notes").scrollIntoViewIfNeeded();
  await expect(card("Notes").locator("iframe")).toBeVisible();
  await card("Scene 9").scrollIntoViewIfNeeded();
  await expect(canvas("Scene 9")).toBeVisible();
  // The scenes left behind have stopped, while an ordinary page keeps its drawing.
  await expect(card("Scene 0").locator("iframe")).toHaveCount(0);
  await expect(card("Notes").locator("iframe")).toHaveCount(1);
});
