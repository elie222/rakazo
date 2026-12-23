import { describe, expect, it } from "vitest";
import type { LineHelper } from "./point-backend.js";
import { helperBackend } from "./point-backend.js";
import { regionVerdict } from "./point-capture.js";
import type { Rect } from "./point-geometry.js";
import type { RawHit } from "./point-target.js";
import { acceptHit, sourceRole } from "./point-target.js";

const window = {
  pid: 4242,
  appId: "com.example.sheets",
  app: "Sheets",
  title: "Budget",
  frame: { x: -1440, y: 0, width: 1440, height: 900 },
};
const context = { ownPids: new Set([1]), newKey: () => "key-1" };

function hit(overrides: Partial<RawHit> = {}): RawHit {
  return {
    status: "ok",
    window,
    chain: [
      { role: "AXStaticText", value: "1,240", frame: { x: -1300, y: 200, width: 40, height: 18 } },
      { role: "AXCell", value: "1,240", frame: { x: -1310, y: 196, width: 80, height: 24 } },
      {
        role: "AXRow",
        name: "Rent 1,240 March",
        frame: { x: -1440, y: 196, width: 900, height: 24 },
      },
      { role: "AXTable", frame: { x: -1440, y: 60, width: 1440, height: 840 } },
    ],
    ...overrides,
  };
}

describe("acceptHit", () => {
  it("snaps to the cell under the pointer, with its row as surroundings", () => {
    const outcome = acceptHit(hit(), context);
    expect(outcome).toMatchObject({
      kind: "target",
      target: {
        key: "key-1",
        rect: { x: -1310, y: 196, width: 80, height: 24 },
        source: { app: "Sheets", role: "cell", label: "1,240", context: "Rent 1,240 March" },
      },
    });
  });

  it("boxes a table header cell by itself, not its whole row", () => {
    const frame = { x: -1310, y: 60, width: 80, height: 24 };
    const outcome = acceptHit(
      hit({
        chain: [
          { role: "column header", name: "Q3", frame },
          { role: "table row", frame: { x: -1440, y: 60, width: 900, height: 24 } },
          { role: "table", frame: { x: -1440, y: 60, width: 1440, height: 840 } },
        ],
      }),
      context,
    );
    expect(outcome).toMatchObject({
      kind: "target",
      target: { rect: frame, source: { role: "cell", label: "Q3" } },
    });
  });

  it("keeps the leaf text of an unnamed cell without copying the whole pane", () => {
    const [leaf, cell, , pane] = hit().chain!;
    const outcome = acceptHit(
      hit({ chain: [leaf!, { ...cell!, value: undefined }, { ...pane!, name: "Other rows" }] }),
      context,
    );
    expect(outcome.kind === "target" && outcome.target.source).toEqual({
      app: "Sheets",
      role: "cell",
      text: "1,240",
      label: "1,240",
      windowTitle: "Budget",
    });
  });

  it("never offers Rakazo's own windows", () => {
    expect(acceptHit(hit({ window: { ...window, pid: 1 } }), context)).toEqual({ kind: "none" });
  });

  it("refuses a secure field anywhere under the pointer", () => {
    const chain = hit().chain!.map((element, index) =>
      index === 1 ? { ...element, protected: true } : element,
    );
    expect(acceptHit(hit({ chain }), context)).toMatchObject({
      kind: "refused",
      reason: "protected",
    });
  });

  it("refuses password managers, sign-in prompts and private browser windows by identity", () => {
    for (const surface of [
      { appId: "com.1password.1password", title: "Vault" },
      { appId: "LogonUI.exe", title: "" },
      { appId: "firefox", title: "Bank — Mozilla Firefox (Private Browsing)" },
      { appId: "firefox", title: "Bank - Mozilla Firefox Private Browsing" },
    ])
      expect(acceptHit(hit({ window: { ...window, ...surface } }), context)).toMatchObject({
        kind: "refused",
        reason: "private",
      });
  });

  it.each([
    ["firefox", "Bank — Mozilla Firefox (Privater Modus)"],
    ["firefox", "Bank — Mozilla Firefox Privater Modus"],
    ["firefox", "Banque — Navigation privée de Mozilla Firefox"],
    ["org.mozilla.firefox", "Banque — Navigation prive\u0301e"],
    ["firefox", "銀行 — Mozilla Firefox プライベートブラウジング"],
    ["firefox", "Банк — Приватный просмотр Mozilla Firefox"],
    ["google-chrome", "Bank - Google Chrome (anonym)"],
    ["chromium", "Banco - Chromium (Modo anônimo)"],
    ["google-chrome", "銀行 - Google Chrome（シークレット モード）"],
    ["chromium", "银行 - Chromium（无痕）"],
  ])("refuses a localized private %s window as an element and as a region", (appId, title) => {
    const surface = { ...window, appId, title };
    expect(acceptHit(hit({ window: surface }), context)).toMatchObject({
      kind: "refused",
      reason: "private",
    });
    expect(regionVerdict([surface])).toEqual({ ok: false, reason: "private" });
  });

  it.each([
    "Bank — Mozilla Firefox",
    "Anonym surfen: so geht es - Google Chrome",
    "Samaran (band) - Wikipedia - Google Chrome",
  ])("still offers an ordinary browser window titled %s", (title) => {
    const surface = { ...window, appId: "firefox", title };
    expect(acceptHit(hit({ window: surface }), context)).toMatchObject({ kind: "target" });
    expect(regionVerdict([surface])).toMatchObject({ ok: true });
  });

  it("refuses text that looks like a key, and an uncertain or ambiguous top window", () => {
    const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
    const chain = [
      { role: "AXStaticText", value: key, frame: { x: -1300, y: 200, width: 40, height: 18 } },
    ];
    expect(acceptHit(hit({ chain }), context)).toMatchObject({ kind: "refused", reason: "secret" });
    expect(acceptHit({ status: "ambiguous" }, context)).toMatchObject({
      reason: "ambiguous",
    });
    expect(acceptHit({ status: "error" }, context)).toEqual({
      kind: "refused",
      reason: "uncertain",
    });
  });

  it("falls back to the whole window as a region when nothing readable is under the pointer", () => {
    const region = {
      kind: "target",
      target: {
        rect: window.frame,
        source: { app: "Sheets", role: "region", label: "Budget" },
      },
    };
    expect(
      acceptHit(hit({ chain: [{ role: "AXTable", frame: window.frame }] }), context),
    ).toMatchObject(region);
    expect(acceptHit(hit({ chain: [] }), context)).toMatchObject(region);
  });

  it("highlights the page or file list rather than the window on blank space inside it", () => {
    const page = { x: -1440, y: 80, width: 1440, height: 820 };
    const point = { x: -700, y: 700 };
    expect(
      acceptHit(
        hit({
          pageTitle: "Notes",
          chain: [
            { role: "document web", frame: page },
            { role: "panel", frame: window.frame },
          ],
        }),
        { ...context, point },
      ),
    ).toMatchObject({
      kind: "target",
      target: { rect: page, source: { role: "region", label: "Budget", pageTitle: "Notes" } },
    });
    const list = { x: -1280, y: 60, width: 1260, height: 820 };
    expect(
      acceptHit(hit({ chain: [{ role: "list", name: "Folder View", frame: list }] }), {
        ...context,
        point,
      }),
    ).toMatchObject({
      kind: "target",
      target: { rect: list, source: { role: "region", label: "Folder View" } },
    });
  });

  it("refuses a crop probe on a credential even when a benign ancestor wins snapping", () => {
    const chain = hit().chain!;
    chain[0]!.value = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
    expect(acceptHit(hit({ chain }), context)).toMatchObject({ kind: "refused", reason: "secret" });
  });

  it("keeps the window when the platform accessibility API fails under the pointer", async () => {
    const helper = (reply: Record<string, unknown>) =>
      helperBackend({ request: async () => reply, stop() {} } as unknown as LineHelper, null);
    const signal = new AbortController().signal;
    const failed = await helper({ status: "error", window }).hit({ x: 1, y: 1 }, signal);
    expect(acceptHit(failed, context)).toMatchObject({
      kind: "target",
      target: { rect: window.frame, source: { role: "region", label: "Budget" } },
    });
    expect(await helper({ status: "error" }).hit({ x: 1, y: 1 }, signal)).toEqual({
      status: "error",
    });
  });

  const firefox = {
    pid: 77,
    appId: "firefox",
    app: "Firefox",
    title: "Calendar — Mozilla Firefox",
    frame: { x: 0, y: 0, width: 1254, height: 1407 },
  };
  const page = { role: "document web", frame: { x: 0, y: 146, width: 1254, height: 1261 } };
  const event = { x: 520, y: 400, width: 273, height: 67 };
  const title = { x: 530, y: 406, width: 253, height: 16 };
  const button = { role: "push button", name: "Launch review 11 AM to 12 PM", frame: event };
  const day = { role: "section", frame: { x: 516, y: 200, width: 281, height: 933 } };
  const cell = { x: 177, y: 340, width: 63, height: 35 };
  const row = { role: "table row", frame: { x: 41, y: 340, width: 198, height: 35 } };
  const table = { role: "table", frame: { x: 41, y: 266, width: 199, height: 109 } };
  const item = { x: 300, y: 200, width: 120, height: 110 };
  const folder = {
    role: "list",
    name: "Folder View",
    frame: { x: 280, y: 120, width: 950, height: 1200 },
  };
  const huge = { x: 0, y: 146, width: 1254, height: 700 };
  const leaf = (role: string, frame: Rect, value: string) => ({ role, value, frame });
  const cases: [string, RawHit["chain"], { x: number; y: number }, Record<string, unknown>][] = [
    [
      "a Firefox table cell",
      [leaf("table cell", cell, "41,500"), row, table, page],
      { x: 190, y: 350 },
      { rect: cell, source: { role: "cell", label: "41,500" } },
    ],
    [
      "a Firefox header cell",
      [leaf("column header", cell, "Q4"), row, table, page],
      { x: 190, y: 350 },
      { rect: cell, source: { role: "cell", label: "Q4" } },
    ],
    [
      "a Firefox cell holding a block",
      [
        leaf("section", { x: 180, y: 345, width: 40, height: 16 }, "EU"),
        { role: "table cell", frame: cell },
        row,
        table,
        page,
      ],
      { x: 190, y: 350 },
      { rect: cell, source: { role: "cell", label: "EU" } },
    ],
    [
      "an image in a Firefox table cell",
      [
        { role: "image", name: "Flag", frame: { x: 180, y: 345, width: 16, height: 16 } },
        leaf("table cell", cell, "EU"),
        row,
        table,
        page,
      ],
      { x: 185, y: 350 },
      { rect: cell, source: { role: "cell", label: "EU" } },
    ],
    [
      "a paragraph in a document",
      [
        leaf("paragraph", { x: 79, y: 400, width: 1096, height: 60 }, "Draft the launch notes."),
        page,
      ],
      { x: 300, y: 420 },
      { rect: { x: 79, y: 400, width: 1096, height: 60 }, source: { role: "paragraph" } },
    ],
    [
      "a heading in a document",
      [{ role: "heading", name: "Inbox", frame: { x: 79, y: 225, width: 1096, height: 77 } }, page],
      { x: 300, y: 250 },
      {
        rect: { x: 79, y: 225, width: 1096, height: 77 },
        source: { role: "heading", label: "Inbox" },
      },
    ],
    [
      "a Dolphin file item",
      [{ role: "list item", name: "notes.txt", frame: item }, folder],
      { x: 350, y: 250 },
      { rect: item, source: { label: "notes.txt" } },
    ],
    [
      "a Dolphin sidebar entry",
      [
        { role: "list item", name: "Home", frame: { x: 10, y: 160, width: 260, height: 40 } },
        { role: "list", name: "Places", frame: { x: 0, y: 120, width: 280, height: 1200 } },
      ],
      { x: 50, y: 170 },
      { rect: { x: 10, y: 160, width: 260, height: 40 }, source: { label: "Home" } },
    ],
    [
      "a toolbar button",
      [
        { role: "push button", name: "Reload", frame: { x: 78, y: 46, width: 34, height: 35 } },
        { role: "tool bar", frame: { x: 0, y: 0, width: 1254, height: 146 } },
      ],
      { x: 90, y: 60 },
      {
        rect: { x: 78, y: 46, width: 34, height: 35 },
        source: { role: "control", label: "Reload" },
      },
    ],
    [
      "blank space in a Chromium document",
      [page],
      { x: 600, y: 1000 },
      { rect: page.frame, source: { role: "region" } },
    ],
    [
      "a paragraph inside a huge link",
      [
        leaf("paragraph", { x: 79, y: 400, width: 600, height: 40 }, "Read more"),
        { role: "link", name: "Story", frame: huge },
        page,
      ],
      { x: 100, y: 410 },
      { rect: { x: 79, y: 400, width: 600, height: 40 }, source: { role: "paragraph" } },
    ],
    [
      "a heading inside a huge clickable region",
      [
        { role: "heading", name: "Pricing", frame: { x: 79, y: 400, width: 600, height: 40 } },
        { role: "push button", name: "Open", frame: huge },
        page,
      ],
      { x: 100, y: 410 },
      {
        rect: { x: 79, y: 400, width: 600, height: 40 },
        source: { role: "heading", label: "Pricing" },
      },
    ],
    [
      "the title line of a calendar event",
      [leaf("section", title, "Launch review"), button, day, page],
      { x: 600, y: 412 },
      { rect: event, source: { role: "control", label: "Launch review 11 AM to 12 PM" } },
    ],
    [
      "the empty part of a calendar event",
      [button, day, page],
      { x: 600, y: 450 },
      { rect: event, source: { role: "control", label: "Launch review 11 AM to 12 PM" } },
    ],
    [
      "static text in a macOS button",
      [
        leaf("AXStaticText", title, "Launch review"),
        { role: "AXButton", name: "Launch review", frame: event },
        { role: "AXGroup", frame: day.frame },
      ],
      { x: 600, y: 412 },
      { rect: event, source: { role: "control" } },
    ],
    [
      "text in a Windows list item",
      [
        leaf("Text", title, "Launch review"),
        { role: "ListItem", name: "Launch review", frame: event },
        { role: "List", frame: day.frame },
      ],
      { x: 600, y: 412 },
      { rect: event, source: { role: "message" } },
    ],
  ];

  it.each(cases)("snaps %s to what Grok would box", (_name, chain, point, target) => {
    expect(acceptHit(hit({ window: firefox, chain }), { ...context, point })).toMatchObject({
      kind: "target",
      target,
    });
  });

  it("refuses a password field inside a calendar event", () => {
    const chain = [{ role: "password text", protected: true, frame: title }, button, day, page];
    expect(
      acceptHit(hit({ window: firefox, chain }), { ...context, point: { x: 600, y: 412 } }),
    ).toMatchObject({ kind: "refused", reason: "protected" });
  });

  it("names roles the same way on every platform", () => {
    expect(["AXCell", "DataItem", "table cell"].map(sourceRole)).toEqual(["cell", "cell", "cell"]);
    expect(["ListItem", "list_item", "AXHeading"].map(sourceRole)).toEqual([
      "message",
      "message",
      "heading",
    ]);
  });
});
