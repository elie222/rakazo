import { createHash } from "node:crypto";
import { SandboxFileTooLargeError, SandboxProviderAccountError } from "@rakazo/adapter-kit";
import { productTextLines } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MCP_SAVED_RESULT_BYTES } from "../../mcp/mcp-saved-result.js";
import type { RunContext } from "../assembly/run-context.js";
import type * as RunMessagesModule from "../assembly/run-messages.js";
import { publishMessage } from "../assembly/run-messages.js";
import type { ToolCall } from "./run-tool-gate.js";
import {
  ComputerFileRefusedError,
  connectorFileReader,
  connectorFileWriter,
  fileTools,
  readWorkspaceFile,
} from "./run-tools-files.js";

function setup() {
  const stored = {
    id: "computer-1",
    homeKey: "home-1",
    scope: "team",
    kind: "boat",
    providerRef: "sandbox-1",
    screenGeneration: 5,
    homeRevision: "revision-1",
    homeRevisionAt: new Date(),
  };
  const findFirst = vi.fn().mockResolvedValue(stored);
  const readStoppedFile = vi.fn().mockResolvedValue(new TextEncoder().encode("saved SECRET"));
  const readFile = vi.fn().mockResolvedValue(new TextEncoder().encode("live contents"));
  const listStoppedFiles = vi
    .fn()
    .mockResolvedValue([{ path: "bots/bot-1/notes-SECRET.txt", kind: "file", size: 12 }]);
  const listFiles = vi
    .fn()
    .mockResolvedValue([{ path: "bots/bot-1/live.txt", kind: "file", size: 4 }]);
  const get = vi.fn().mockResolvedValue(stored);
  const controller = new AbortController();
  const ctx = {
    bot: { id: "bot-1" },
    thread: { groupId: null },
    run: { spaceId: "space-1" },
    computer: { stored, kind: stored.kind, mode: "team", lazy: {}, get },
    context: { signal: controller.signal },
    deps: {
      prisma: { computer: { findFirst } },
      sandbox: { readStoppedFile, readFile, listStoppedFiles, listFiles },
    },
    secrets: ["SECRET"],
  } as unknown as RunContext;
  const read = (path: string) =>
    fileTools.read_file!(ctx, { name: "read_file", args: { path } } as unknown as ToolCall);
  const list = (path = "") =>
    fileTools.list_files!(ctx, { name: "list_files", args: { path } } as unknown as ToolCall);
  return { read, list, readStoppedFile, listStoppedFiles, get, findFirst, stored, controller };
}

describe("read_file with a suspended computer", () => {
  it("returns redacted text from the stopped disk without claiming the computer", async () => {
    const { read, readStoppedFile, get, findFirst, stored } = setup();
    const result = await read("notes.txt");
    expect(result).toMatchObject({ path: "notes.txt", totalLines: 1 });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(readStoppedFile).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: stored.providerRef }),
      "bots/bot-1/notes.txt",
      expect.anything(),
      expect.objectContaining({ savedAt: stored.homeRevisionAt }),
    );
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: "suspended",
          screenGeneration: stored.screenGeneration,
        }),
      }),
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("discards saved bytes if the computer changes before the read returns", async () => {
    const { read, findFirst, get, stored } = setup();
    findFirst.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
    await expect(read("notes.txt")).resolves.toMatchObject({ content: "live contents" });
    expect(get).toHaveBeenCalledOnce();
  });

  it("uses the live reader when the provider's optional snapshot read fails", async () => {
    const { read, readStoppedFile, get } = setup();
    readStoppedFile.mockRejectedValueOnce(new SandboxProviderAccountError());
    await expect(read("notes.txt")).resolves.toMatchObject({ content: "live contents" });
    expect(get).toHaveBeenCalledOnce();
  });

  it("does not wake the computer if the run is cancelled during the snapshot read", async () => {
    const { read, readStoppedFile, get, controller } = setup();
    readStoppedFile.mockImplementationOnce(async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    });
    await expect(read("notes.txt")).rejects.toMatchObject({ name: "AbortError" });
    expect(get).not.toHaveBeenCalled();
  });

  it("reports a verified oversized file without waking, and retries if the computer changed", async () => {
    const { read, readStoppedFile, findFirst, get, stored } = setup();
    const tooLarge = new SandboxFileTooLargeError(250_000);
    readStoppedFile.mockRejectedValueOnce(tooLarge);
    await expect(read("notes.txt")).resolves.toMatchObject({
      error: expect.stringContaining("file is over"),
    });
    expect(get).not.toHaveBeenCalled();

    readStoppedFile.mockRejectedValueOnce(tooLarge);
    findFirst.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
    await expect(read("notes.txt")).resolves.toMatchObject({ content: "live contents" });
    expect(get).toHaveBeenCalledOnce();
  });

  it("uses the live computer to materialize attachments before reading", async () => {
    const { read, findFirst, get } = setup();
    await expect(read("attachments/upload.txt")).resolves.toMatchObject({
      content: "live contents",
    });
    expect(findFirst).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledOnce();
  });

  it("lists files from the stopped disk without waking the computer", async () => {
    const { list, listStoppedFiles, get, stored } = setup();
    const result = await list("");
    expect(listStoppedFiles).toHaveBeenCalledWith(
      expect.objectContaining({ providerRef: stored.providerRef }),
      "bots/bot-1",
      expect.anything(),
      expect.objectContaining({ savedAt: stored.homeRevisionAt }),
    );
    expect(result).toMatchObject({ path: "" });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(get).not.toHaveBeenCalled();
  });

  it("falls back to live list_files when stopped listing returns undefined", async () => {
    const { list, listStoppedFiles, get } = setup();
    listStoppedFiles.mockResolvedValueOnce(undefined);
    await expect(list("")).resolves.toMatchObject({
      entries: [expect.objectContaining({ path: "live.txt" })],
    });
    expect(get).toHaveBeenCalledOnce();
  });
});

describe("attach_file with a path it cannot read", () => {
  const attach = (path: string, mode = "personal") =>
    fileTools.attach_file!(
      {
        bot: { id: "bot-1" },
        run: { id: "run-1", spaceId: "space-1", trigger: "user" },
        thread: { id: "thread-1" },
        computer: { mode, get: async () => ({}) },
        context: { signal: new AbortController().signal },
        deps: {
          artifacts: {},
          events: { append: async () => undefined },
          sandbox: {
            readFile: async () => {
              throw new Error("missing");
            },
          },
        },
        secrets: [],
      } as unknown as RunContext,
      { name: "attach_file", args: { path }, finish: async (result: unknown) => result } as never,
    );

  it("says an absolute path outside the home cannot be attached", async () => {
    await expect(attach("/tmp/report.pdf")).resolves.toMatchObject({
      error: expect.stringContaining("copy it into your home first"),
    });
  });

  it("says a missing relative path starts at the bot's own home", async () => {
    await expect(attach("out/report.pdf", "team")).resolves.toMatchObject({
      error: expect.stringContaining("starts at your home (bots/bot-1)"),
    });
  });
});

vi.mock("../assembly/run-messages.js", async (original) => ({
  ...(await original<typeof RunMessagesModule>()),
  publishMessage: vi.fn(),
}));

const run = { trigger: "user" };
const deps = {};
const images = ["https://images.example.test/photo.png"];
const show = (items: unknown[], secrets: string[] = []) =>
  fileTools.show_products!(
    { run, deps, secrets } as RunContext,
    {
      args: { items },
      finish: async (result: unknown) => result,
    } as unknown as ToolCall,
  );

describe("show_products", () => {
  beforeEach(() => vi.mocked(publishMessage).mockReset());
  it("drops unsafe URLs before publishing", async () => {
    expect(
      await show([
        {
          title: " Kettle ",
          href: "javascript:void(0)",
          images: ["http://shop.example.test/image", ...images],
        },
        {
          title: "Mug",
          href: " HTTPS://SHOP.example.test/mug ",
          images: ["https://user@shop.example.test/image", "https://images.example.test/mug.png"],
        },
      ]),
    ).toEqual({ shown: 2 });
    expect(publishMessage).toHaveBeenCalledExactlyOnceWith(deps, run, "bot", [
      {
        kind: "products",
        items: [
          { title: "Kettle", images },
          {
            title: "Mug",
            href: "https://shop.example.test/mug",
            images: ["https://images.example.test/mug.png"],
          },
        ],
      },
    ]);
  });

  it("leaves out a product left with no safe photo and keeps the rest as given", async () => {
    const mug = {
      title: "Mug",
      price: "$5",
      badge: "Top rated",
      store: "Shop",
      href: "https://shop.example.test/mug",
      images: ["https://images.example.test/mug.png", "https://images.example.test/mug-2.png"],
      rating: 4.5,
      reviews: 12,
      inStock: false,
      variant: "Blue / M",
    };
    expect(
      await show([{ title: "Kettle", images: ["http://shop.example.test/kettle.png"] }, mug]),
    ).toEqual({ shown: 1 });
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [mug],
    });
  });

  it("keeps the good products when another is left unusable by cleaning", async () => {
    const mug = { title: "Mug", images };
    const longPath = `https://images.example.test/${"é".repeat(700)}`;
    expect(
      await show(
        [
          { title: "\u200b\u200b", images },
          { title: "Kettle", images: [longPath] },
          { title: "Priced", images, price: "x".repeat(80) },
          mug,
        ],
        [],
      ),
    ).toEqual({ shown: 2 });
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [{ title: "Priced", images, price: "x".repeat(80) }, mug],
    });
  });

  it("refuses products when none is left with a safe photo", async () => {
    const result = await show([
      { title: "Kettle", images: ["http://shop.example.test/kettle.png"] },
      { title: "Mug", images: ["https://user@shop.example.test/mug.png"] },
    ]);
    expect(result).toEqual({ error: expect.stringContaining("No product can be shown") });
    expect(publishMessage).not.toHaveBeenCalled();
  });

  it("shows each photo once, however the bot wrote its address", async () => {
    const photo = "https://images.example.test/mug.png";
    await show([{ title: "Mug", images: [photo, "HTTPS://IMAGES.example.test/mug.png", photo] }]);
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [{ title: "Mug", images: [photo] }],
    });
  });

  it("redacts registered secrets in text and removes secret-bearing URLs", async () => {
    const secret = "synthetic-secret-value";
    await show(
      [
        {
          title: `Kettle ${secret}`,
          price: secret,
          badge: secret,
          store: secret,
          href: `https://shop.example.test/${secret}`,
          images: [`https://images.example.test/${secret}`, ...images],
        },
      ],
      [secret],
    );
    expect(publishMessage).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(publishMessage).mock.calls)).not.toContain(secret);
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [
        {
          title: "Kettle [redacted]",
          price: "[redacted]",
          badge: "[redacted]",
          store: "[redacted]",
          images,
        },
      ],
    });
  });

  it.each([
    ["path", "https://shop.example.test/%73ynthetic-secret-value"],
    ["query", "https://shop.example.test/p?q=synthetic%2Dsecret%2Dvalue"],
    ["hash", "https://shop.example.test/p#synthetic-%73ecret-value"],
    ["host", "https://synthetic-%73ecret-value.example.test/p"],
    ["double encoding", "https://shop.example.test/%2573ynthetic-secret-value"],
    ["a malformed escape beside it", "https://shop.example.test/%ZZ/%73ynthetic-secret-value"],
    ["a truncated escape beside it", "https://shop.example.test/%7/p?q=%73ynthetic-secret-value"],
  ])(
    "leaves out a photo and a link that hold the secret percent-encoded in the %s",
    async (_, url) => {
      await show(
        [{ title: "Mug", href: url, images: [url, ...images] }],
        ["synthetic-secret-value"],
      );
      expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
        kind: "products",
        items: [{ title: "Mug", images }],
      });
    },
  );

  it("keeps a URL with a malformed escape that holds no secret", async () => {
    const href = "https://shop.example.test/100%/mug";
    await show([{ title: "Mug", href, images }], ["synthetic-secret-value"]);
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [{ title: "Mug", href, images }],
    });
  });

  it("redacts a secret even when directional controls split it", async () => {
    // Readers drop directional controls, which would rejoin the secret.
    const secret = "synthetic-secret-value";
    const split = "synthetic-\u202Esecret-value";
    await show([{ title: `Kettle ${split}`, price: split, store: split, images }], [secret]);
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [{ title: "Kettle [redacted]", price: "[redacted]", store: "[redacted]", images }],
    });
  });

  it("redacts a secret that readers would rejoin by collapsing whitespace", async () => {
    const secret = "synthetic secret value";
    const spaced = "synthetic  secret\tvalue";
    await show([{ title: `Kettle ${spaced}`, price: spaced, store: spaced, images }], [secret]);
    expect(productTextLines(vi.mocked(publishMessage).mock.calls[0]?.[3][0])).toEqual([
      "Kettle [redacted]: [redacted] ([redacted])",
    ]);
  });

  it("redacts a secret written verbatim that collapsing whitespace would change", async () => {
    const secret = "synthetic  secret";
    await show([{ title: `Kettle ${secret}`, price: secret, store: secret, images }], [secret]);
    const block = vi.mocked(publishMessage).mock.calls[0]?.[3][0];
    expect(block).toEqual({
      kind: "products",
      items: [
        {
          title: "Kettle [redacted]",
          price: "[redacted]",
          store: "[redacted]",
          images,
        },
      ],
    });
    expect(productTextLines(block)).toEqual(["Kettle [redacted]: [redacted] ([redacted])"]);
  });

  it("drops a URL whose normalized form exposes a secret", async () => {
    await show(
      [
        {
          title: "Kettle",
          href: "https://shop.example.test/x/../private-path",
          images: ["https://shop.example.test/x/../private-path/photo", ...images],
        },
        { title: "Mug", href: "https://SHOP.example.test/mug", images },
      ],
      ["shop.example.test/private-path"],
    );
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [
        { title: "Kettle", images },
        { title: "Mug", href: "https://shop.example.test/mug", images },
      ],
    });
  });

  it("omits a rating or review count that matches a secret", async () => {
    await show(
      [
        { title: "Kettle", rating: 0, reviews: 4815162342, images },
        { title: "Mug", rating: 4.5, reviews: 12, images },
      ],
      ["4815162342"],
    );
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [
        { title: "Kettle", rating: 0, images },
        { title: "Mug", rating: 4.5, reviews: 12, images },
      ],
    });
  });

  it("drops an item whose fields join into a secret in its text line", async () => {
    const secret = "Kettle: $4815.16";
    await show(
      [
        { title: "Kettle", price: "$4815.16", images },
        { title: "Mug", price: "$5", images },
      ],
      [secret],
    );
    const block = vi.mocked(publishMessage).mock.calls[0]?.[3][0];
    expect(block).toEqual({ kind: "products", items: [{ title: "Mug", price: "$5", images }] });
    expect(productTextLines(block)).toEqual(["Mug: $5"]);
  });

  it("refuses products whose joined text forms a secret", async () => {
    const items = [
      { title: "Desk chair", images },
      { title: "Travel mug", images },
    ];
    for (const secret of ["Desk chair\nTravel mug", "Desk chair, Travel mug"])
      expect(await show(items, [secret])).toEqual({ error: expect.any(String) });
    expect(publishMessage).not.toHaveBeenCalled();
  });

  it("refuses more than ten supplied products and never publishes invalid items", async () => {
    expect(await show(Array(11).fill({ title: "Kettle", images }))).toEqual({
      error: expect.any(String),
    });
    expect(await show([{ title: "Kettle", rating: 8, images }])).toEqual({
      error: expect.stringContaining("items[0].rating"),
    });
    // Valid as supplied, but nothing is left of the title once readers drop directional controls.
    expect(await show([{ title: "\u202E", images }])).toEqual({
      error: expect.stringContaining("No product can be shown"),
    });
    // Nothing visible would render either.
    expect(await show([{ title: "\u200B\u200D\uFE0F", images }])).toEqual({
      error: expect.stringContaining("No product can be shown"),
    });
    expect(publishMessage).not.toHaveBeenCalled();
    // Joiners and variation selectors inside a visible title stay.
    const emoji = "\u{1F469}\u200D\u{1F4BB}\uFE0F";
    expect(await show([{ title: emoji, images }])).toEqual({ shown: 1 });
    expect(vi.mocked(publishMessage).mock.calls[0]?.[3][0]).toEqual({
      kind: "products",
      items: [{ title: emoji, images }],
    });
  });

  it("reports nothing shown when the run posts no message", async () => {
    vi.mocked(publishMessage).mockResolvedValueOnce(null);
    expect(await show([{ title: "Kettle", images }])).toEqual({ shown: 0 });
  });
});

describe("computer file helpers without a computer", () => {
  it("connectorFileReader fails without starting a computer when none is configured", async () => {
    const get = vi.fn();
    const ctx = {
      bot: { id: "bot-1" },
      computer: { available: false, mode: "team", get },
      context: { signal: new AbortController().signal },
      deps: { sandbox: { readFile: vi.fn() } },
    } as unknown as RunContext;
    const read = connectorFileReader(ctx, { name: "upload_file" } as unknown as ToolCall);
    await expect(read("report.pdf")).rejects.toThrow("no computer is configured for this bot");
    expect(get).not.toHaveBeenCalled();
  });

  it("readWorkspaceFile returns an error without starting a computer when none is configured", async () => {
    const get = vi.fn();
    const ctx = {
      bot: { id: "bot-1" },
      computer: { available: false, mode: "team", get },
      context: { signal: new AbortController().signal },
      deps: { artifacts: { get: vi.fn() }, sandbox: { readFile: vi.fn() } },
    } as unknown as RunContext;
    await expect(
      readWorkspaceFile(ctx, { name: "message_bot" } as unknown as ToolCall, "report.pdf"),
    ).resolves.toEqual({ error: "no computer is configured for this bot" });
    expect(get).not.toHaveBeenCalled();
  });
});

describe("connectorFileWriter", () => {
  function writer(
    existing: string[] = [],
    { writeOffered = true, listable = true, secrets = ["SECRET"] } = {},
  ) {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    // Like a computer, listing a folder that holds nothing fails.
    const listFiles = vi.fn(async (_computer: unknown, directory: string) => {
      if (!listable) throw new Error("computer unreachable");
      const prefix = directory ? `${directory}/` : "";
      const names = existing
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length).split("/")[0]!);
      if (directory && !names.length) throw new Error("no such directory");
      return [...new Set(names)].map((name) => ({ path: prefix + name, kind: "file", size: 1 }));
    });
    const append = vi.fn().mockResolvedValue(undefined);
    const markDirty = vi.fn();
    const ctx = {
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      run: { spaceId: "space-1" },
      runId: "run-1",
      computer: {
        mode: "team",
        get: vi.fn().mockResolvedValue({ id: "computer-1" }),
        checkpoint: { markDirty },
      },
      context: { signal: new AbortController().signal },
      deps: { sandbox: { writeFile, listFiles }, events: { append } },
      tools: { builtins: writeOffered ? [{ name: "write_file" }] : [] },
      secrets,
    } as unknown as RunContext;
    const prepare = connectorFileWriter(ctx, {
      name: "mcp__shop__list_products",
      executionId: "exec-1",
    } as unknown as ToolCall);
    const write = async (path: string, text: string, options?: { overwrite?: boolean }) =>
      (await prepare(path, options))(text);
    return { prepare, write, writeFile, append, markDirty };
  }

  it("writes the text where write_file would, without the run's secrets, and records it", async () => {
    const { write, writeFile, append, markDirty } = writer(["bots/bot-1/notes.txt"]);
    const saved = await write("results/page-1.json", '["SECRET"]');
    const content = new TextEncoder().encode('["[redacted]"]');
    expect(saved).toEqual({
      path: "results/page-1.json",
      bytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
      text: '["[redacted]"]',
    });
    expect(markDirty).toHaveBeenCalledOnce();
    expect(writeFile).toHaveBeenCalledWith(
      { id: "computer-1" },
      { path: "bots/bot-1/results/page-1.json", content },
      expect.anything(),
    );
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "computer.command",
        payload: expect.objectContaining({ kind: "write_file", bytes: content.byteLength }),
      }),
    );
  });

  it("resolves shared/ paths to the Team Computer's shared folder", async () => {
    const { write, writeFile } = writer();
    await write("shared/catalog.json", "[]");
    expect(writeFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ path: "shared/catalog.json" }),
      expect.anything(),
    );
  });

  it.each([
    ["/etc/catalog.json", "not a path inside your home folder"],
    ["../catalog.json", "not a path inside your home folder"],
    ["  ", "not a path inside your home folder"],
    ["results/catalog", "needs a file extension"],
    ["results/SECRET.json", "contains a secret"],
    ["/etc/SECRET", "contains a secret"],
  ])("refuses %j", async (path, message) => {
    const { write, writeFile } = writer();
    await expect(write(path, "[]")).rejects.toThrow(message);
    await expect(write(path, "[]")).rejects.toBeInstanceOf(ComputerFileRefusedError);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses to write for a bot that may not write files", async () => {
    const { write, writeFile } = writer([], { writeOffered: false });
    await expect(write("a.json", "[]")).rejects.toThrow("may not write files");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses an existing file unless asked to overwrite it", async () => {
    const { write, writeFile } = writer(["bots/bot-1/results/page-1.json"]);
    await expect(write("results/page-1.json", "[]")).rejects.toThrow(
      "results/page-1.json already exists",
    );
    expect(writeFile).not.toHaveBeenCalled();
    await write("results/page-1.json", "[]", { overwrite: true });
    expect(writeFile).toHaveBeenCalledOnce();
  });

  it("refuses a file that appeared while the connector ran", async () => {
    const existing: string[] = [];
    const { prepare, writeFile } = writer(existing);
    const write = await prepare("a.json");
    existing.push("bots/bot-1/a.json");
    await expect(write("[]")).rejects.toThrow("already exists");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses text that redaction pushed past the size limit", async () => {
    const { write, writeFile } = writer([], { secrets: ["SEC"] });
    const text = `${"x".repeat(MAX_MCP_SAVED_RESULT_BYTES - 3)}SEC`;
    await expect(write("a.txt", text)).rejects.toThrow("over the 16.0 MB");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("checks the path before anything is written", async () => {
    const { prepare, writeFile } = writer(["bots/bot-1/a.json"]);
    await expect(prepare("a.json")).rejects.toThrow("already exists");
    await expect(prepare("A.JSON")).rejects.toThrow("already exists");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("removes a run secret that JSON escaped", async () => {
    const { write } = writer([], { secrets: ['pa"ss\\word'] });
    const saved = await write("a.json", JSON.stringify({ token: 'pa"ss\\word' }));
    expect(saved.text).toBe('{"token":"[redacted]"}');
  });

  it("keeps JSON parseable when a run secret is a number in it", async () => {
    const { write } = writer([], { secrets: ["123456"] });
    const saved = await write("a.json", JSON.stringify({ pin: 123456, note: "x" }));
    expect(JSON.parse(saved.text)).toEqual({ pin: "[redacted]", note: "x" });
    const exact = await write("b.json", '{"pin":123456,"id":98765432109876543210}');
    expect(exact.text).toBe('{"pin":"[redacted]","id":98765432109876543210}');
  });

  it("removes an escaped run secret from JSON inside other text", async () => {
    const { write } = writer([], { secrets: ["SECRET"] });
    const saved = await write("a.txt", '{"token":"\\u0053ECRET"}\nDone.');
    expect(saved.text).toBe('{"token":"[redacted]"}\nDone.');
  });

  it("removes a run secret and a server credential that overlap in one pass", async () => {
    const { prepare } = writer([], { secrets: ["run-secret-AAA"] });
    const saved = await (await prepare("a.txt"))("x run-secret-AAA-server-key y", [
      "AAA-server-key",
    ]);
    expect(saved.text).toBe("x [redacted] y");
  });

  it("keeps every value when a redacted key matches another", async () => {
    const { write } = writer([], { secrets: ["SECRET"] });
    const saved = await write("a.json", '{"SECRET":1,"[redacted]":2}');
    expect(JSON.parse(saved.text)).toEqual({ "[redacted]": 1, "[redacted] (2)": 2 });
  });

  it("refuses a new file when it cannot check that the file is absent", async () => {
    const { write, writeFile } = writer([], { listable: false });
    await expect(write("results/page-1.json", "[]")).rejects.toThrow("could not be checked");
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("fails without starting a computer when none is configured", async () => {
    const get = vi.fn();
    const ctx = {
      bot: { id: "bot-1" },
      computer: { available: false, mode: "team", get },
      context: { signal: new AbortController().signal },
      deps: { sandbox: { writeFile: vi.fn() } },
      secrets: [],
    } as unknown as RunContext;
    const prepare = connectorFileWriter(ctx, { name: "mcp__shop__x" } as unknown as ToolCall);
    await expect(prepare("a.json")).rejects.toThrow("no computer is configured for this bot");
    expect(get).not.toHaveBeenCalled();
  });
});
