import { gunzipSync } from "node:zlib";
import { PAGE_MAP_FILES_PATH } from "@rakazo/core/page-viewer";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mountMapFiles } from "./map-files.js";

const STYLE = {
  version: 8,
  metadata: { from: "https://maps.example/?key=secret" },
  "font-faces": { Noto: "https://maps.example/noto.ttf?key=secret" },
  sprite: "https://maps.example/signs?key=secret",
  glyphs: "https://maps.example/fonts/{fontstack}/{range}.pbf?key=secret",
  sources: {
    streets: { type: "vector", url: "/planet.json?key=secret", home: "//maps.example?key=secret" },
    drawing: { type: "geojson", data: "https://maps.example/data.json?key=secret" },
    picture: { type: "image", url: "https://maps.example/a.png?key=secret", coordinates: [] },
    film: { type: "video", urls: ["https://maps.example/a.mp4?key=secret"], coordinates: [] },
    far: { type: "vector", tiles: ["https://other.example/{z}/{x}/{y}.pbf"] },
  },
  layers: [
    { id: "drawing", type: "line", source: "drawing" },
    { id: "picture", type: "raster", source: "picture" },
    { id: "sign", type: "background", paint: { "background-pattern": "https://x.example/secret" } },
    {
      id: "names",
      metadata: { from: "https://maps.example/?key=secret" },
      type: "symbol",
      source: "streets",
      layout: {
        "text-field": "{name}",
        "text-font": [
          "case",
          true,
          ["literal", ["Noto Sans"]],
          ["literal", ["Noto Bold", "Arial"]],
        ],
      },
    },
  ],
};
const PLANET = {
  tiles: ["https://maps.example/v1/{z}/{x}/{y}.pbf?key=secret"],
  minzoom: 0,
  maxzoom: 14,
  data: ["https://maps.example/data.json?key=secret"],
  attribution:
    '<a title="a > b" href="//maps.example?key=secret">Fake maps</a> https://x.example/secret',
};
// A "close path" that repeats 268 million times. Reading it takes all of a reader's memory.
const BROKEN_TILE = Uint8Array.from([0x1a, 0x08, 0x12, 0x06, 0x22, 0x04, 0xff, 0xff, 0xff, 0x7f]);

function server(answers: Record<string, () => Response> = {}, env: NodeJS.ProcessEnv = {}) {
  const asked: string[] = [];
  const app = new Hono();
  mountMapFiles(
    app,
    (c) => c.req.header("x-ip") ?? "1.1.1.1",
    { MAP_STYLE_URL: "https://maps.example/style.json?key=secret", ...env },
    async (input) => {
      const url = String(input);
      asked.push(url);
      const { pathname } = new URL(url);
      if (answers[pathname]) return answers[pathname]();
      if (pathname === "/style.json") return Response.json(STYLE);
      if (pathname === "/planet.json") return Response.json(PLANET);
      return new Response("tile");
    },
  );
  const read = (file: string, headers = {}) =>
    app.request(`${PAGE_MAP_FILES_PATH}?file=${encodeURIComponent(file)}`, { headers });
  return { read, asked };
}

describe("map files", () => {
  it("names the style's files without telling a page where they are", async () => {
    const { read, asked } = server();
    const response = await read("light");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const text = await response.text();
    expect(text).not.toMatch(/https?:|secret/);
    expect(JSON.parse(text)).toMatchObject({
      sprite: [{ id: "default", url: "map://light/signs/default" }],
      glyphs: "map://light/font/{fontstack}/{range}",
      sources: { streets: { tiles: ["map://light/tile/streets/{z}/{x}/{y}"], maxzoom: 14 } },
      layers: [{ id: "names", type: "symbol", source: "streets" }],
      metadata: { attribution: "Fake maps" },
    });
    // What is not drawn from tiles is left out with its layers, and the rest of the map stays.
    expect(Object.keys(JSON.parse(text).sources)).toEqual(["streets", "far"]);
    expect(JSON.parse(text).layers).toHaveLength(1);

    asked.length = 0;
    for (const file of [
      "light/tile/streets/2/3/1",
      "dark/tile/streets/0/0/0",
      "light/font/Noto%20Sans/256-511",
      "light/font/Noto Bold,Arial/0-255",
      "light/signs/default@2x.png",
    ]) {
      expect((await read(file)).status, file).toBe(200);
    }
    expect(asked.filter((url) => !url.includes(".json"))).toEqual([
      "https://maps.example/v1/2/3/1.pbf?key=secret",
      "https://maps.example/v1/0/0/0.pbf?key=secret",
      "https://maps.example/fonts/Noto%20Sans/256-511.pbf?key=secret",
      "https://maps.example/fonts/Noto%20Bold%2CArial/0-255.pbf?key=secret",
      "https://maps.example/signs@2x.png?key=secret",
    ]);
  });

  it("sends nothing a page made up to the map server", async () => {
    const { read, asked } = server();
    await read("light");
    asked.length = 0;
    for (const file of [
      "",
      "light/",
      "light/tile/streets/2/9/1",
      "light/tile/streets/15/9000/9000",
      "light/tile/streets/2/01/1",
      "light/tile/streets/2/1/secret",
      "light/tile/streets/2/1/1/secret",
      "light/tile/__proto__/0/0/0",
      "light/font/secret/0-255",
      "light/font/Noto Sans,Noto Sans/0-255",
      "light/font/Noto Sans/1-256",
      "light/font/Noto Sans/0-255.secret",
      "light/signs/secret.png",
      "light/signs/default@3x.png",
      "light/../../../secret",
      "https://other.example/secret",
      "%E0%A4%A",
    ]) {
      expect((await read(file)).status, file).toBe(404);
    }
    // Only the range's start counts, so its end cannot carry anything either.
    await read("light/font/Noto Sans/0-99999");
    expect(asked).toEqual(["https://maps.example/fonts/Noto%20Sans/0-255.pbf?key=secret"]);
  });

  it("never reads from another server, also not through a redirect", async () => {
    const to = (location: string) => () =>
      new Response(null, { status: 302, headers: { location } });
    const { read, asked } = server({
      "/v1/1/0/0.pbf": to("http://127.0.0.1/admin"),
      "/v1/1/0/1.pbf": to("/moved.pbf"),
      "/v1/1/1/1.pbf": to("/v1/1/1/1.pbf"),
    });
    expect((await read("light/tile/far/0/0/0")).status).toBe(502);
    expect((await read("light/tile/streets/1/0/0")).status).toBe(502);
    expect((await read("light/tile/streets/1/1/1")).status).toBe(502);
    expect((await read("light/tile/streets/1/0/1")).status).toBe(200);
    expect(new Set(asked.map((url) => new URL(url).host))).toEqual(new Set(["maps.example"]));
  });

  it("passes a broken tile on unread, and says when a file is missing or too large", async () => {
    const { read } = server({
      "/v1/1/0/0.pbf": () => new Response(BROKEN_TILE),
      "/v1/1/0/1.pbf": () => new Response(null, { status: 404 }),
      "/v1/1/1/0.pbf": () => new Response(new Uint8Array(5 * 1024 * 1024)),
      "/v1/1/1/1.pbf": () => new Response("down", { status: 500 }),
    });
    const broken = await read("light/tile/streets/1/0/0");
    expect(new Uint8Array(await broken.arrayBuffer())).toEqual(BROKEN_TILE);
    const sea = await read("light/tile/streets/1/0/1");
    expect([sea.status, (await sea.arrayBuffer()).byteLength]).toEqual([200, 0]);
    expect((await read("light/tile/streets/1/1/0")).status).toBe(502);
    expect((await read("light/tile/streets/1/1/1")).status).toBe(502);
  });

  it("reads a failed style again on the next request", async () => {
    let down = true;
    const { read } = server({
      "/style.json": () => (down ? new Response("down", { status: 503 }) : Response.json(STYLE)),
    });
    expect((await read("light")).status).toBe(502);
    down = false;
    expect((await read("light")).status).toBe(200);
  });

  it("sends the library packed, and only once to a browser that kept it", async () => {
    const { read } = server();
    const packed = await read("library", { "accept-encoding": "gzip" });
    const bytes = new Uint8Array(await packed.arrayBuffer());
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(bytes.byteLength).toBeLessThan(500_000);
    expect(gunzipSync(bytes).toString()).toContain("RakazoMap");
    const etag = packed.headers.get("etag")!;
    expect((await read("library", { "if-none-match": etag })).status).toBe(304);
  });

  it("answers 404 without a map server, and 429 past a reader's limits", async () => {
    const off = server({}, { MAP_STYLE_URL: "" });
    expect((await off.read("library")).status).toBe(404);
    expect((await server({}, { MAP_STYLE_URL: "nonsense" }).read("light")).status).toBe(404);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    onTestFinished(() => clock.mockRestore());
    const { read } = server();
    const fill = async (minute: number) => {
      clock.mockReturnValue(start + minute * 60_000);
      let answered = 0;
      while ((await read("light")).status === 200) answered += 1;
      return answered;
    };
    for (let minute = 0; minute < 25; minute += 1) expect(await fill(minute)).toBe(400);
    expect(await fill(25)).toBe(0);
    expect((await read("light")).headers.get("retry-after")).toBe("86400");
    expect((await read("light", { "x-ip": "2.2.2.2" })).status).toBe(200);
    expect(await fill(24 * 60)).toBe(400);
  });
});
